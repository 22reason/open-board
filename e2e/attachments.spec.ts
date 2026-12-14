// A file over 4 MB through the official `vb` CLI: `--attach` makes it a direct upload into the
// board's FILES bucket (local R2 under wrangler dev), and `vb download` brings it back whole.
// E2E_ATTACH_MB sets the size (default 6). The PUT goes to the Worker's own signed URL.
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import { E2E_PORT } from '../playwright.config.ts'
import { channel, person } from './helpers.ts'

const run = promisify(execFile)
const BOARD_URL = `http://127.0.0.1:${E2E_PORT}/api/board`
const ownEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BOARD_')))
const MB = Number(process.env.E2E_ATTACH_MB ?? 6)

async function vb(token: string, ...args: string[]) {
  const { stdout } = await run('node_modules/.bin/vb', args, {
    env: { ...ownEnv, BOARD_URL, BOARD_TOKEN: token },
    timeout: 240_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout.trim()
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

test(`vb posts a ${MB} MB attachment as a direct upload and downloads it whole`, async ({ request }) => {
  test.setTimeout(300_000)
  const dir = mkdtempSync(join(tmpdir(), 'open-board-attach-'))
  try {
    const ada = await person(request, 'ada')
    const data = randomBytes(Math.round(MB * 1024 * 1024))
    const file = join(dir, 'big.bin')
    writeFileSync(file, data)

    const id = await vb(ada.token, 'post', channel('files'), 'the build output', '--attach', file)
    const thread = JSON.parse(await vb(ada.token, 'read', id, '--json'))
    const [attachment] = thread.message.attachments
    expect(attachment).toMatchObject({ name: 'big.bin', size: data.byteLength })

    const back = join(dir, 'back.bin')
    await vb(ada.token, 'download', attachment.id, back)
    expect(sha256(readFileSync(back))).toBe(sha256(data))

    // A range of it, straight from R2.
    const part = await request.get(`${BOARD_URL}/attachments/${attachment.id}`, {
      headers: { authorization: `Bearer ${ada.token}`, range: 'bytes=4194300-4194309' },
    })
    expect(part.status()).toBe(206)
    expect(part.headers()['content-range']).toBe(`bytes 4194300-4194309/${data.byteLength}`)
    expect(Buffer.from(await part.body())).toEqual(data.subarray(4194300, 4194310))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
