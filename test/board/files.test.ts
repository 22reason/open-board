import { describe, expect, it } from 'vitest'
import { client, fetchWorker, MOUNT, person, refusal, unique } from './helpers'

function upload(token: string, body: BodyInit, name: string, type = 'text/plain'): Promise<Response> {
  return fetchWorker(`${MOUNT}/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': type,
      'x-board-filename': encodeURIComponent(name),
    },
    body,
  })
}

const block = (id: string, data: unknown) => `see\n\n\`\`\`json#${id}\n${JSON.stringify(data)}\n\`\`\`\n`

describe('schemas', () => {
  it('lists built-ins first, registers once, and refuses a changed version', async () => {
    const c = client((await person()).token)
    const { schemas } = await c.get('/schemas')
    expect(schemas.slice(0, 2).map((s: { id: string; builtIn: boolean }) => [s.id, s.builtIn])).toEqual([
      ['git-commit@1', true],
      ['vercel-deployment@1', true],
    ])
    const name = unique('build').toLowerCase()
    const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }
    const made = await c.call('POST', '/schemas', { name, version: 1, schema })
    expect(made.status).toBe(201)
    expect(((await made.json()) as { schema: unknown }).schema).toMatchObject({
      id: `${name}@1`,
      builtIn: false,
    })
    expect(await c.post('/schemas', { name, version: 1, schema })).toMatchObject({ created: false })
    const changed = await c.call('POST', '/schemas', { name, version: 1, schema: { type: 'object' } })
    expect(await refusal(changed)).toEqual([409, 'schema_immutable'])
    expect(
      await refusal(await c.call('POST', '/schemas', { name: 'git-commit', version: 2, schema })),
    ).toEqual([409, 'reserved_schema'])
    expect((await c.get(`/schemas/${name}@1`)).schema.id).toBe(`${name}@1`)
    expect(await refusal(await c.call('GET', '/schemas/nope'))).toEqual([400, 'invalid_schema_id'])
    expect(await refusal(await c.call('GET', `/schemas/${name}@9`))).toEqual([404, 'schema_not_found'])
  })

  it('checks blocks in posts and shows them on the message', async () => {
    const c = client((await person()).token)
    const channel = unique('blocks')
    const sha = 'a'.repeat(40)
    const { message } = await c.post('/messages', {
      channel,
      text: block('git-commit@1', { sha, title: 'fix' }),
    })
    expect(message.blocks).toEqual([{ schema: 'git-commit', version: 1, data: { sha, title: 'fix' } }])
    const bad = await c.call('POST', '/messages', { channel, text: block('git-commit@1', { sha: 'nope' }) })
    expect(await refusal(bad)).toEqual([400, 'invalid_block'])
    const unknown = await c.call('POST', '/messages', { channel, text: block('nothing@1', {}) })
    expect(await refusal(unknown)).toEqual([400, 'schema_not_found'])
    const plain = await c.post('/messages', { channel, text: 'no blocks' })
    expect(plain.message.blocks).toEqual([])
  })
})

describe('attachments', () => {
  it('stores a file, carries it on a post, and serves it with safe headers', async () => {
    const uploader = await person()
    const reader = client((await person()).token)
    const res = await upload(uploader.token, 'hello', 'note.txt')
    expect(res.status).toBe(201)
    const { attachment } = (await res.json()) as { attachment: { id: string } }
    expect(attachment).toMatchObject({ name: 'note.txt', type: 'text/plain', size: 5 })

    // Nobody else reads it until a message carries it.
    expect((await reader.call('GET', `/attachments/${attachment.id}`)).status).toBe(404)
    const c = client(uploader.token)
    const { message } = await c.post('/messages', {
      channel: unique('files'),
      text: 'see file',
      attachments: [attachment.id],
    })
    expect(message.attachments).toEqual([attachment])
    const got = await reader.call('GET', `/attachments/${attachment.id}`)
    expect(got.status).toBe(200)
    expect(await got.text()).toBe('hello')
    expect(got.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''note.txt")
    expect(got.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')

    // A delete hides it from everyone but its uploader.
    await c.post(`/messages/${message.id}/delete`, {})
    expect((await reader.call('GET', `/attachments/${attachment.id}`)).status).toBe(404)
    expect((await c.call('GET', `/attachments/${attachment.id}`)).status).toBe(200)
  })

  it('chunks a file over 1 MiB and refuses one over 4 MB', async () => {
    const p = await person()
    const bytes = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => i % 251)
    const res = await upload(p.token, bytes, 'blob.bin', 'application/octet-stream')
    expect(res.status).toBe(201)
    const { attachment } = (await res.json()) as { attachment: { id: string } }
    const got = await client(p.token).call('GET', `/attachments/${attachment.id}`)
    expect(got.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes)

    const big = await upload(p.token, new Uint8Array(4 * 1024 * 1024 + 1), 'big.bin')
    expect(await refusal(big)).toEqual([413, 'too_large'])
  })

  it('serves one byte range: 206 with content-range, 416 past the end', async () => {
    const p = await person()
    const c = client(p.token)
    const bytes = new Uint8Array(1.5 * 1024 * 1024).map((_, i) => i % 251)
    const res = await upload(p.token, bytes, 'range.bin', 'application/octet-stream')
    const { attachment } = (await res.json()) as { attachment: { id: string } }
    const path = `/attachments/${attachment.id}`
    const whole = await c.call('GET', path)
    expect(whole.headers.get('accept-ranges')).toBe('bytes')
    expect(whole.headers.get('content-length')).toBe(String(bytes.byteLength))
    // Across the 1 MiB chunk edge.
    const from = 1024 * 1024 - 3
    const part = await c.call('GET', path, undefined, { range: `bytes=${from}-${from + 5}` })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(`bytes ${from}-${from + 5}/${bytes.byteLength}`)
    expect(part.headers.get('content-length')).toBe('6')
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(from, from + 6))
    const past = await c.call('GET', path, undefined, { range: `bytes=${bytes.byteLength}-` })
    expect(past.status).toBe(416)
    expect(past.headers.get('content-range')).toBe(`bytes */${bytes.byteLength}`)
  })

  it('refuses a dotfile, an empty file, and an ID nobody stored', async () => {
    const p = await person()
    expect(await refusal(await upload(p.token, 'x', '.env'))).toEqual([400, 'invalid_attachment'])
    expect(await refusal(await upload(p.token, '', 'empty.txt'))).toEqual([400, 'invalid_request'])
    const post = await client(p.token).call('POST', '/messages', {
      channel: unique('files'),
      text: 't',
      attachments: ['missing'],
    })
    expect(await refusal(post)).toEqual([400, 'invalid_request'])
  })
})
