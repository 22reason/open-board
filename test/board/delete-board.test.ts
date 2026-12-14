import { describe, expect, it } from 'vitest'
import { admin, type Client, client, fetchWorker, ORIGIN, person, refusal, socket, unique } from './helpers'

const del = (name: string, confirm?: string, token = 'test-admin') =>
  fetchWorker(
    `${ORIGIN}/api/admin/boards/${encodeURIComponent(name)}${confirm === undefined ? '' : `?confirm=${encodeURIComponent(confirm)}`}`,
    { method: 'DELETE', headers: { authorization: `Bearer ${token}` } },
  )

const listed = async (): Promise<string[]> =>
  ((await (await admin('/boards')).json()) as { boards: { name: string }[] }).boards.map((b) => b.name)

/** A new board and a person to write on it. */
async function board(): Promise<{ name: string; c: Client }> {
  const name = unique('del').toLowerCase()
  expect((await admin('/boards', { name })).status).toBe(201)
  return { name, c: client((await person()).token, `${ORIGIN}/api/boards/${name}`) }
}

describe('DELETE /api/admin/boards/:name', () => {
  it('wipes the board and drops it from the list; requests to it are then a 404', async () => {
    const { name, c } = await board()
    const { message } = await c.post('/messages', { channel: 'notes', text: 'gone soon' })
    const res = await del(name, name)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ board: name, deleted: true, files: 0 })
    expect(await listed()).not.toContain(name)
    expect(await refusal(await c.call('GET', `/messages/${message.id}`))).toEqual([404, 'board_not_found'])
    expect(await refusal(await c.call('POST', '/messages', { channel: 'notes', text: 'x' }))).toEqual([
      404,
      'board_not_found',
    ])
  })

  it('a board created again under the same name starts empty', async () => {
    const { name, c } = await board()
    const { message } = await c.post('/messages', { channel: 'notes', text: 'old' })
    await c.post('/messages', { channel: 'notes', text: 'older' })
    expect((await del(name, name)).status).toBe(200)
    expect((await admin('/boards', { name })).status).toBe(201)
    expect((await c.call('GET', `/messages/${message.id}`)).status).toBe(404)
    const { message: fresh } = await c.post('/messages', { channel: 'notes', text: 'new' })
    expect((await c.get(`/messages/${fresh.id}`)).message.text).toBe('new')
    // Ids restart as on a brand-new board: nothing of the old Log (its head, its caches) is left.
    const other = await board()
    const { message: first } = await other.c.post('/messages', { channel: 'notes', text: 'first' })
    expect(fresh.id).toBe(first.id)
    const listed = (await c.get('/messages?channel=notes')) as { messages: { text: string }[] }
    expect(listed.messages.map((m) => m.text)).toEqual(['new'])
  })

  it('closes live sockets with 1001', async () => {
    const { name, c } = await board()
    const live = await socket(c.token, 'mode=app&channel=notes', {}, `${ORIGIN}/api/boards/${name}`)
    const closed = new Promise<number>((done) => live.ws.addEventListener('close', (e) => done(e.code)))
    expect((await del(name, name)).status).toBe(200)
    expect(await closed).toBe(1001)
  })

  it('a write in flight during the delete fails and never reaches a board recreated under the name', async () => {
    const { name, c } = await board()
    await c.post('/messages', { channel: 'notes', text: 'warm' })
    const enc = new TextEncoder()
    let body!: ReadableStreamDefaultController<Uint8Array>
    const pending = fetchWorker(`${ORIGIN}/api/boards/${name}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
      body: new ReadableStream<Uint8Array>({
        start: (k) => {
          body = k
        },
      }),
      // @ts-expect-error workerd needs it for a streamed request body; lib.dom's RequestInit lacks it
      duplex: 'half',
    })
    body.enqueue(enc.encode('{"channel":"notes",'))
    await new Promise((r) => setTimeout(r, 200))
    expect((await del(name, name)).status).toBe(200)
    body.enqueue(enc.encode('"text":"from the deleted board"}'))
    body.close()
    expect(await refusal(await pending)).toEqual([404, 'board_not_found'])
    expect((await admin('/boards', { name })).status).toBe(201)
    const listed = (await c.get('/messages?channel=notes')) as { messages: unknown[] }
    expect(listed.messages).toEqual([])
  })

  it('leaves other boards alone', async () => {
    const a = await board()
    const b = await board()
    const { message } = await b.c.post('/messages', { channel: 'notes', text: 'stays' })
    expect((await del(a.name, a.name)).status).toBe(200)
    expect(await listed()).toContain(b.name)
    expect((await b.c.get(`/messages/${message.id}`)).message.text).toBe('stays')
  })

  it('never deletes general or bb, even when bb exists', async () => {
    await admin('/boards', { name: 'bb' })
    expect(await refusal(await del('general', 'general'))).toEqual([400, 'invalid_request'])
    expect(await refusal(await del('bb', 'bb'))).toEqual([400, 'invalid_request'])
    expect(await listed()).toContain('bb')
  })

  it('refuses without the name repeated, for an unknown board and for a non-admin', async () => {
    const { name, c } = await board()
    const { message } = await c.post('/messages', { channel: 'notes', text: 'kept' })
    expect(await refusal(await del(name))).toEqual([400, 'invalid_request'])
    expect(await refusal(await del(name, `${name}x`))).toEqual([400, 'invalid_request'])
    expect(await refusal(await del('Bad Name', 'Bad Name'))).toEqual([400, 'invalid_request'])
    const missing = unique('nope').toLowerCase()
    expect(await refusal(await del(missing, missing))).toEqual([404, 'board_not_found'])
    expect(await refusal(await del(name, name, (await person()).token))).toEqual([403, 'forbidden'])
    expect(await listed()).toContain(name)
    expect((await c.get(`/messages/${message.id}`)).message.text).toBe('kept')
  })
})
