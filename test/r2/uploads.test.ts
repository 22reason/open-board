import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { type BoardDO, migrate, SCHEMA_VERSION } from '../../src/board/do'
import { SqlStore } from '../../src/storage/store'
import { UPLOAD_GRACE_MS, uploadSigner } from '../../src/storage/uploads'
import {
  admin,
  type Client,
  client,
  fetchWorker,
  MOUNT,
  ORIGIN,
  person,
  refusal,
  unique,
} from '../board/helpers'

const FILES = (env as unknown as { FILES: R2Bucket }).FILES
const MiB = 1024 * 1024
const general = () => env.BOARD.get(env.BOARD.idFromName('board:general'))

interface Ticket {
  id: string
  url: string
  headers: Record<string, string>
  expiresAt: string
}

const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)))
const sha256 = async (data: Uint8Array) => b64(await crypto.subtle.digest('SHA-256', data))
const pattern = (size: number, seed = 0) => new Uint8Array(size).map((_, i) => (i + seed) % 251)

async function start(c: Client, body: Record<string, unknown>): Promise<Ticket> {
  const res = await c.call('POST', '/attachments/uploads', body)
  if (res.status !== 200) throw new Error(`start: ${res.status} ${await res.text()}`)
  return res.json()
}

const put = (url: string, headers: Record<string, string>, body: BodyInit) =>
  fetchWorker(url, { method: 'PUT', headers, body })

const finish = (c: Client, id: string) => c.call('POST', `/attachments/uploads/${id}`, {})

/** The ticket's URL with one query parameter changed. */
function tampered(url: string, key: string, value: string): string {
  const u = new URL(url)
  u.searchParams.set(key, value)
  return u.toString()
}

describe('direct uploads into R2', () => {
  it('takes a 6 MB file on a Worker URL and finishes it once, for its uploader only', async () => {
    const uploader = client((await person()).token)
    const other = client((await person()).token)
    const data = pattern(6 * MiB)
    const ticket = await start(uploader, {
      name: 'demo.mp4',
      type: 'video/mp4',
      size: data.byteLength,
      sha256: await sha256(data),
    })
    expect(ticket.url.startsWith(`${MOUNT}/attachments/uploads/${ticket.id}/data?`)).toBe(true)
    expect(ticket.headers).toEqual({ 'content-type': 'video/mp4' })
    expect(Date.parse(ticket.expiresAt)).toBeGreaterThan(Date.now())

    expect(await refusal(await finish(uploader, ticket.id))).toEqual([409, 'not_uploaded'])
    const early = await uploader.call('POST', '/messages', {
      channel: unique('up'),
      text: 'too soon',
      attachments: [ticket.id],
    })
    expect(await refusal(early)).toEqual([400, 'invalid_request'])

    expect((await put(ticket.url, ticket.headers, data)).status).toBe(200)
    // The URL fills its key once.
    expect(await refusal(await put(ticket.url, ticket.headers, data))).toEqual([409, 'duplicate_id'])

    expect(await refusal(await finish(other, ticket.id))).toEqual([404, 'attachment_not_found'])
    const done = await finish(uploader, ticket.id)
    expect(done.status).toBe(201)
    const { attachment } = (await done.json()) as { attachment: unknown }
    const want = { id: ticket.id, name: 'demo.mp4', type: 'video/mp4', size: data.byteLength }
    expect(attachment).toEqual(want)
    const again = await finish(uploader, ticket.id)
    expect(again.status).toBe(201)
    expect(await again.json()).toEqual({ attachment: want })
    expect(await refusal(await finish(other, ticket.id))).toEqual([404, 'attachment_not_found'])

    const { message } = await uploader.post('/messages', {
      channel: unique('up'),
      text: 'the demo',
      attachments: [ticket.id],
    })
    expect(message.attachments).toEqual([want])
    const got = await other.call('GET', `/attachments/${ticket.id}`)
    expect(got.status).toBe(200)
    expect(got.headers.get('content-length')).toBe(String(data.byteLength))
    expect(got.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''demo.mp4")
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(data)

    const listed = await FILES.list({ prefix: 'attachments/' })
    expect(listed.objects.some((o) => o.key.endsWith(`/${ticket.id}`))).toBe(true)
  })

  it('refuses a tampered, expired, or wrong-size PUT', async () => {
    const c = client((await person()).token)
    const data = pattern(5 * MiB, 7)
    const ticket = await start(c, { name: 'x.bin', size: data.byteLength })
    const key = new URL(ticket.url).searchParams.get('key')!
    for (const [param, value] of [
      ['size', String(data.byteLength + 1)],
      ['type', 'text/html'],
      ['key', `${key}x`],
      ['exp', String(Date.now() + 10 * 60 * 60 * 1000)],
      ['sig', 'AAAA'],
    ] as const) {
      const res = await put(tampered(ticket.url, param, value), ticket.headers, data)
      expect(await refusal(res), param).toEqual([403, 'forbidden'])
    }
    expect(await refusal(await put(ticket.url, ticket.headers, data.slice(1)))).toEqual([
      400,
      'size_mismatch',
    ])
    expect(await refusal(await put(ticket.url, ticket.headers, pattern(5 * MiB + 1)))).toEqual([
      413,
      'too_large',
    ])
    expect(await FILES.head(key)).toBeNull()

    // A URL signed with this board's secret, already expired.
    const signer = uploadSigner({ FILES, UPLOAD_SECRET: 'test-upload' })!
    const expired = await signer({
      mount: MOUNT,
      id: ticket.id,
      key,
      size: data.byteLength,
      type: 'application/octet-stream',
      expiresAt: Date.now() - 1,
    })
    expect(await refusal(await put(expired.url, expired.headers, data))).toEqual([403, 'forbidden'])
    // A URL signed with another secret.
    const forged = await uploadSigner({ FILES, UPLOAD_SECRET: 'not-ours' })!({
      mount: MOUNT,
      id: ticket.id,
      key,
      size: data.byteLength,
      type: 'application/octet-stream',
      expiresAt: Date.now() + 60_000,
    })
    expect(await refusal(await put(forged.url, forged.headers, data))).toEqual([403, 'forbidden'])

    expect((await put(ticket.url, ticket.headers, data)).status).toBe(200)
    expect((await finish(c, ticket.id)).status).toBe(201)
  })

  it("refuses bytes that don't match the start's sha256, and the upload stays open", async () => {
    const c = client((await person()).token)
    const data = pattern(5 * MiB, 3)
    const ticket = await start(c, {
      name: 'x.bin',
      size: data.byteLength,
      sha256: await sha256(pattern(5 * MiB)),
    })
    expect(await refusal(await put(ticket.url, ticket.headers, data))).toEqual([400, 'invalid_request'])
    expect(await refusal(await finish(c, ticket.id))).toEqual([409, 'not_uploaded'])
  })

  it('answers size_mismatch when the object in R2 is another size', async () => {
    const c = client((await person()).token)
    const ticket = await start(c, { name: 'x.bin', size: 5 * MiB })
    await FILES.put(new URL(ticket.url).searchParams.get('key')!, pattern(10))
    expect(await refusal(await finish(c, ticket.id))).toEqual([400, 'size_mismatch'])
  })

  it('checks the start: size limit, body, name', async () => {
    const c = client((await person()).token)
    const call = (body: unknown) => c.call('POST', '/attachments/uploads', body)
    expect(await refusal(await call({ name: 'big.bin', size: 12 * MiB + 1 }))).toEqual([413, 'too_large'])
    expect(await refusal(await call({ name: 'x', size: 0 }))).toEqual([400, 'invalid_request'])
    expect(await refusal(await call({ name: 'x', size: 1, extra: 1 }))).toEqual([400, 'invalid_request'])
    expect(await refusal(await call({ name: 'x', size: 1, sha256: 'nope' }))).toEqual([
      400,
      'invalid_request',
    ])
    expect(await refusal(await call({ name: '.env', size: 1 }))).toEqual([400, 'invalid_attachment'])
    expect(await refusal(await c.call('POST', '/attachments/uploads/nothing', {}))).toEqual([
      404,
      'attachment_not_found',
    ])
    // A file over 4 MB in one request still points at direct uploads.
    const big = await fetchWorker(`${MOUNT}/attachments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${c.token}`, 'x-board-filename': 'big.bin' },
      body: pattern(4 * MiB + 1),
    })
    expect(await refusal(big)).toEqual([413, 'too_large'])
  })

  it('drops an unfinished upload and its bytes on the alarm after its URL expired', async () => {
    const c = client((await person()).token)
    const data = pattern(5 * MiB)
    const ticket = await start(c, { name: 'x.bin', size: data.byteLength })
    const key = new URL(ticket.url).searchParams.get('key')!
    expect((await put(ticket.url, ticket.headers, data)).status).toBe(200)
    await runInDurableObject(general(), async (_do: BoardDO, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull()
      state.storage.sql.exec(
        'UPDATE uploads SET expires_at = ? WHERE id = ?',
        Date.now() - UPLOAD_GRACE_MS - 1000,
        ticket.id,
      )
    })
    expect(await runDurableObjectAlarm(general())).toBe(true)
    expect(await FILES.head(key)).toBeNull()
    expect(await refusal(await finish(c, ticket.id))).toEqual([404, 'attachment_not_found'])
  })
})

describe('attachments with R2 bound', () => {
  async function stored(token: string, body: string, name = 'note.txt'): Promise<string> {
    const res = await fetchWorker(`${MOUNT}/attachments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain', 'x-board-filename': name },
      body,
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { attachment: { id: string } }).attachment.id
  }

  it('puts a small upload in R2, not in SQLite', async () => {
    const p = await person()
    const id = await stored(p.token, 'hello')
    const listed = await FILES.list({ prefix: 'attachments/' })
    expect(listed.objects.some((o) => o.key.endsWith(`/${id}`))).toBe(true)
    await runInDurableObject(general(), async (_do: BoardDO, state) => {
      const row = state.storage.sql
        .exec<{ n: number }>('SELECT COUNT(*) AS n FROM attachment_chunks WHERE attachment_id = ?', id)
        .one()
      expect(row.n).toBe(0)
    })
  })

  it('streams ranges from R2: 206 with content-range, 416 past the end', async () => {
    const p = await person()
    const c = client(p.token)
    const id = await stored(p.token, 'hello world')
    const whole = await c.call('GET', `/attachments/${id}`)
    expect(whole.status).toBe(200)
    expect(whole.headers.get('accept-ranges')).toBe('bytes')
    expect(whole.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
    expect(whole.headers.get('x-content-type-options')).toBe('nosniff')
    expect(whole.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(whole.headers.get('x-ob-file')).toBeNull()
    expect(await whole.text()).toBe('hello world')

    const part = await c.call('GET', `/attachments/${id}`, undefined, { range: 'bytes=0-4' })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 0-4/11')
    expect(part.headers.get('content-length')).toBe('5')
    expect(await part.text()).toBe('hello')
    const suffix = await c.call('GET', `/attachments/${id}`, undefined, { range: 'bytes=-5' })
    expect(await suffix.text()).toBe('world')
    const past = await c.call('GET', `/attachments/${id}`, undefined, { range: 'bytes=11-' })
    expect(past.status).toBe(416)
    expect(past.headers.get('content-range')).toBe('bytes */11')
  })

  it('still serves a file stored in SQLite before R2 was bound', async () => {
    const p = await person()
    const id = unique('old')
    await runInDurableObject(general(), async (_do: BoardDO, state) => {
      await new SqlStore(state.storage.sql).put(id, new TextEncoder().encode('from sqlite'))
      state.storage.sql.exec(
        "INSERT INTO attachments (id, uploader, name, type, size, chunks, created_at) VALUES (?, ?, 'old.txt', 'text/plain', 11, 1, ?)",
        id,
        p.principal.id,
        Date.now(),
      )
    })
    const res = await client(p.token).call('GET', `/attachments/${id}`, undefined, { range: 'bytes=5-' })
    expect(res.status).toBe(206)
    expect(await res.text()).toBe('sqlite')
  })

  it('migrates a v2 board, then stores files in R2 on it', async () => {
    const name = unique('v2').toLowerCase()
    expect((await admin('/boards', { name })).status).toBe(201)
    const mount = `${ORIGIN}/api/boards/${name}`
    const p = await person()
    const c = client(p.token, mount)
    await c.post('/messages', { channel: 'general', text: 'wake the board' })
    const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      const sql = state.storage.sql
      sql.exec('DROP TABLE uploads')
      sql.exec('ALTER TABLE attachments DROP COLUMN r2_key')
      sql.exec('ALTER TABLE schedules DROP COLUMN creator_token')
      sql.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version'")
      migrate(sql)
      expect(sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").one().value).toBe(
        String(SCHEMA_VERSION),
      )
    })
    const ticket = await start(c, { name: 'x.bin', size: 5 * MiB })
    expect(ticket.url.startsWith(`${mount}/attachments/uploads/`)).toBe(true)
    expect((await put(ticket.url, ticket.headers, pattern(5 * MiB))).status).toBe(200)
    expect((await finish(c, ticket.id)).status).toBe(201)
  })
})
