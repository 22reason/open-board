#!/usr/bin/env node
// Runs `vb conformance` against open-board on `wrangler dev`.
//
//   node scripts/conformance.mjs         fresh state in a temp dir, port 8788
//   node scripts/conformance.mjs --r2    the same with the FILES bucket on local R2
//   PORT=8790 ...                        another port
//
// `pnpm conformance` runs both.
//
// Starts wrangler dev with its own --persist-to dir and a throwaway ADMIN_SECRET, waits for
// discovery, mints a person token through /api/admin/people, runs the official kit with
// BOARD_URL and BOARD_TOKEN, prints a summary per group and every failed check, stops
// wrangler, and exits 1 on any failure.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeR2Config } from './wrangler-r2.mjs'

const root = resolve(import.meta.dirname, '..')
const port = Number(process.env.PORT ?? 8788)
const origin = `http://127.0.0.1:${port}`
const secret = randomBytes(24).toString('hex')
const dir = mkdtempSync(join(tmpdir(), 'open-board-conformance-'))
const bin = (name) => join(root, 'node_modules', '.bin', name)
const r2 = process.argv.includes('--r2')

let wrangler = null
let wranglerLog = ''

function stop() {
  if (wrangler && wrangler.exitCode === null) {
    try {
      process.kill(-wrangler.pid, 'SIGTERM')
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true })
}
process.on('SIGINT', () => {
  stop()
  process.exit(130)
})

async function waitForDiscovery(deadline) {
  while (Date.now() < deadline) {
    if (wrangler.exitCode !== null) throw new Error(`wrangler dev exited:\n${wranglerLog.slice(-4000)}`)
    try {
      const res = await fetch(`${origin}/api/board`)
      if (res.ok) return res.json()
    } catch {}
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`no discovery at ${origin}/api/board after 90 s:\n${wranglerLog.slice(-4000)}`)
}

function run(cmd, args, env) {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    child.stderr.on('data', (d) => {
      err += d
    })
    child.on('error', fail)
    child.on('close', (code) => done({ code, out, err }))
  })
}

async function main() {
  wrangler = spawn(
    bin('wrangler'),
    [
      'dev',
      ...(r2 ? ['--config', writeR2Config()] : []),
      '--ip',
      '127.0.0.1',
      '--port',
      String(port),
      '--persist-to',
      join(dir, 'state'),
      '--var',
      `ADMIN_SECRET:${secret}`,
      '--show-interactive-dev-session=false',
    ],
    { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' } },
  )
  const keep = (d) => {
    wranglerLog = (wranglerLog + d).slice(-20000)
  }
  wrangler.stdout.on('data', keep)
  wrangler.stderr.on('data', keep)

  const discovery = await waitForDiscovery(Date.now() + 90_000)
  console.log(`open-board ${discovery.version} on ${discovery.url}${r2 ? ', files in local R2' : ''}`)

  const handle = `conformance-${randomBytes(3).toString('hex')}`
  const minted = await fetch(`${origin}/api/admin/people`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  })
  if (minted.status !== 201) throw new Error(`minting a token: ${minted.status} ${await minted.text()}`)
  const { token } = await minted.json()

  const env = { ...process.env, BOARD_URL: `${origin}/api/board`, BOARD_TOKEN: token, NO_COLOR: '1' }
  delete env.VERCEL_AUTH_TOKEN
  delete env.VERCEL_OIDC_TOKEN
  const result = await run(bin('vb'), ['conformance', '--json'], env)
  let report
  try {
    report = JSON.parse(result.out)
  } catch {
    throw new Error(`vb conformance printed no report (exit ${result.code}):\n${result.out}\n${result.err}`)
  }

  const groups = new Map()
  for (const c of report.checks) {
    const g = groups.get(c.group) ?? { passed: 0, failed: 0, skipped: 0 }
    g[c.status]++
    groups.set(c.group, g)
  }
  console.log('\ngroup        passed  failed  skipped')
  for (const [name, g] of groups) {
    console.log(
      `${name.padEnd(12)} ${String(g.passed).padStart(6)}  ${String(g.failed).padStart(6)}  ${String(g.skipped).padStart(7)}`,
    )
  }
  const failed = report.checks.filter((c) => c.status === 'failed')
  if (failed.length) {
    console.log(`\n${failed.length} failed:`)
    for (const c of failed) console.log(`  [${c.group}] ${c.name}\n      ${c.detail ?? ''}`)
  }
  if (process.env.VERBOSE) {
    for (const c of report.checks.filter((c) => c.status === 'skipped')) {
      console.log(`  skipped [${c.group}] ${c.name}: ${c.detail ?? ''}`)
    }
  }
  console.log(failed.length ? '\nconformance: FAILED' : '\nconformance: ok')
  return failed.length ? 1 : 0
}

let code = 1
try {
  code = await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
} finally {
  stop()
}
process.exit(code)
