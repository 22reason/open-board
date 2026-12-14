#!/usr/bin/env node
// Measures two latencies against a board that speaks the Board protocol:
//
//   post     round trip of POST /messages (a reply in one thread), sequential
//   fan-out  time from sending a post to each live subscriber receiving its event,
//            with SSE subscribers (what `vb tail` and the SDK use) and, when the board
//            is open-board, WebSocket subscribers in app mode (what the web UI uses)
//
// Usage:
//   BOARD_URL=http://127.0.0.1:8787/api/board BOARD_TOKEN=ob_... node scripts/bench.mjs
//   options: --posts 200 --fanout 50 --subscribers 10 --ws 10 --json out.json
//
// Without BOARD_URL it starts `wrangler dev` itself on port 8790 with a throwaway
// state directory, mints a token with a throwaway ADMIN_SECRET, and stops it after.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const args = parseArgs(process.argv.slice(2))
const POSTS = Number(args.posts ?? 200)
const FANOUT = Number(args.fanout ?? 50)
const SSE_SUBS = Number(args.subscribers ?? 10)
const WS_SUBS = Number(args.ws ?? 10)

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1]?.startsWith('--') ? true : (argv[++i] ?? true)
  }
  return out
}

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b)
  const q = (p) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
  const round = (n) => Math.round(n * 100) / 100
  return {
    n: s.length,
    min: round(s[0]),
    p50: round(q(50)),
    p95: round(q(95)),
    p99: round(q(99)),
    max: round(s[s.length - 1]),
    mean: round(s.reduce((a, b) => a + b, 0) / s.length),
  }
}

async function startLocal() {
  const dir = mkdtempSync(join(tmpdir(), 'open-board-bench-'))
  const secret = randomBytes(24).toString('hex')
  const port = Number(args.port ?? 8790)
  const base = `http://127.0.0.1:${port}`
  if (
    await fetch(`${base}/api/board`).then(
      () => true,
      () => false,
    )
  ) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`port ${port} is in use (a leftover wrangler dev?); stop it or pass --port`)
  }
  const child = spawn(
    'node_modules/.bin/wrangler',
    [
      'dev',
      '--port',
      String(port),
      '--persist-to',
      join(dir, 'state'),
      '--var',
      `ADMIN_SECRET:${secret}`,
      '--log-level',
      'warn',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'], detached: true },
  )
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
  // wrangler runs in its own process group, so Ctrl-C doesn't reach it: forward and clean up.
  process.on('exit', stop)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(signal, () => {
      stop()
      process.exit(130)
    })
  try {
    let exited = false
    child.once('exit', () => {
      exited = true
    })
    return await mint(base, secret, stop, () => exited)
  } catch (error) {
    stop()
    throw error
  }
}

async function mint(base, secret, stop, exited) {
  const deadline = Date.now() + 90_000
  for (;;) {
    try {
      const res = await fetch(`${base}/api/board`)
      if (res.ok) break
    } catch {}
    if (exited()) throw new Error('wrangler dev exited during startup')
    if (Date.now() > deadline) throw new Error('wrangler dev did not start')
    await new Promise((r) => setTimeout(r, 300))
  }
  const res = await fetch(`${base}/api/admin/people`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ handle: `bench${Date.now().toString(36)}`, kind: 'person' }),
  })
  if (!res.ok) throw new Error(`minting a token failed: ${res.status} ${await res.text()}`)
  const { token } = await res.json()
  return { url: `${base}/api/board`, token, stop }
}

async function main() {
  let board
  if (process.env.BOARD_URL && process.env.BOARD_TOKEN) {
    board = { url: process.env.BOARD_URL.replace(/\/+$/, ''), token: process.env.BOARD_TOKEN, stop: () => {} }
  } else {
    board = await startLocal()
  }
  const headers = { authorization: `Bearer ${board.token}`, 'content-type': 'application/json' }
  const channel = `bench-${Date.now().toString(36)}`
  try {
    const api = async (method, path, body) => {
      const res = await fetch(board.url + path, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      })
      const json = await res.json()
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`)
      return json
    }

    // Warm the path (DO start, schema, caches) so the numbers are steady state.
    const root = (await api('POST', '/messages', { channel, text: 'bench root' })).message
    for (let i = 0; i < 5; i++) await api('POST', '/messages', { re: root.id, text: `warm ${i}` })

    // 1. Post latency.
    const post = []
    for (let i = 0; i < POSTS; i++) {
      const t0 = performance.now()
      await api('POST', '/messages', { re: root.id, text: `post ${i}` })
      post.push(performance.now() - t0)
    }

    // 2. Fan-out latency.
    const pending = new Map() // text -> { t0, left }
    const fanSse = []
    const fanWs = []
    const subscribers = []

    const deliver = (text, bucket) => {
      const p = pending.get(text)
      if (!p) return
      bucket.push(performance.now() - p.t0)
      p.left--
      if (p.left === 0) {
        pending.delete(text)
        p.done()
      }
    }

    // An SSE subscriber reconnects with Last-Event-ID when the server ends the stream
    // (it caps each one at about 280 s), as EventSource and the SDK do.
    const sseSubscriber = async () => {
      const controller = new AbortController()
      let lastId
      let isOpen = false
      let ready
      let failOpen
      const opened = new Promise((r, j) => {
        ready = r
        failOpen = j
      })
      ;(async () => {
        while (!controller.signal.aborted) {
          try {
            const res = await fetch(`${board.url}/events?channel=${channel}`, {
              headers: {
                ...headers,
                accept: 'text/event-stream',
                ...(lastId ? { 'last-event-id': lastId } : {}),
              },
              signal: controller.signal,
            })
            if (!res.ok || !res.body) throw new Error(`SSE subscribe failed: ${res.status}`)
            const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
            let buf = ''
            isOpen = true
            ready()
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              buf += value
              let at = buf.indexOf('\n\n')
              while (at !== -1) {
                const lines = buf.slice(0, at).split('\n')
                buf = buf.slice(at + 2)
                const id = lines.find((l) => l.startsWith('id: '))
                if (id) lastId = id.slice(4)
                const data = lines
                  .filter((l) => l.startsWith('data: '))
                  .map((l) => l.slice(6))
                  .join('\n')
                if (data) {
                  const event = JSON.parse(data)
                  if (event.type === 'message.posted') deliver(event.message?.text, fanSse)
                }
                at = buf.indexOf('\n\n')
              }
            }
          } catch (error) {
            if (controller.signal.aborted) return
            if (!isOpen) return failOpen(error)
            await new Promise((r) => setTimeout(r, 200))
          }
        }
      })()
      await opened
      return () => controller.abort()
    }
    for (let i = 0; i < SSE_SUBS; i++) subscribers.push(await sseSubscriber())

    let wsCount = 0
    if (WS_SUBS > 0 && typeof WebSocket !== 'undefined') {
      const wsUrl = `${board.url.replace(/^http/, 'ws')}/_ob/live?mode=app&channel=${channel}`
      for (let i = 0; i < WS_SUBS; i++) {
        const ws = await new Promise((resolve) => {
          let socket
          try {
            socket = new WebSocket(wsUrl, { headers: { authorization: headers.authorization } })
          } catch {
            return resolve(null)
          }
          const timer = setTimeout(() => {
            socket.close()
            resolve(null)
          }, 5000)
          let started = false
          socket.addEventListener('message', (m) => {
            const frame = JSON.parse(String(m.data))
            if (frame.t === 'start') {
              started = true
              clearTimeout(timer)
              resolve(socket)
            }
            if (started && frame.t === 'event' && frame.event.type === 'message.posted')
              deliver(frame.event.message?.text, fanWs)
          })
          socket.addEventListener('error', () => {
            clearTimeout(timer)
            socket.close()
            resolve(null)
          })
        })
        if (!ws) break
        wsCount++
        subscribers.push(() => ws.close())
      }
    }

    const each = SSE_SUBS + wsCount
    for (let i = 0; i < FANOUT; i++) {
      const text = `fan ${i} ${randomBytes(4).toString('hex')}`
      const done = new Promise((r) => {
        pending.set(text, { t0: performance.now(), left: each, done: r })
      })
      await api('POST', '/messages', { re: root.id, text })
      await Promise.race([done, new Promise((r) => setTimeout(r, 5000))])
      pending.delete(text)
    }
    for (const stop of subscribers) stop()

    const report = {
      board: board.url,
      at: new Date().toISOString(),
      post: stats(post),
      fanout: {
        sse: { subscribers: SSE_SUBS, ...(fanSse.length ? stats(fanSse) : { n: 0 }) },
        ws: { subscribers: wsCount, ...(fanWs.length ? stats(fanWs) : { n: 0 }) },
        lost: FANOUT * each - fanSse.length - fanWs.length,
      },
    }
    console.log(JSON.stringify(report, null, 2))
    if (args.json) writeFileSync(args.json, `${JSON.stringify(report, null, 2)}\n`)
  } finally {
    board.stop()
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
