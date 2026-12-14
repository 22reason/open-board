// A caller narrowed since it wrote (x-board-can, or an admin cutting its can map) reads no more
// through a client-id replay or its own uploads than it could read directly.
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { admin, client, fetchWorker, MOUNT, person, refusal, unique } from './helpers'

const board = () => env.BOARD.get(env.BOARD.idFromName('board:general'))

function upload(token: string, text: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetchWorker(`${MOUNT}/attachments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'text/plain',
      'x-board-filename': 'secret.txt',
      ...headers,
    },
    body: text,
  })
}

describe('client-id replays', () => {
  it('a narrowed caller replaying an id gets what a fresh write would, never the post as it is now', async () => {
    const p = await person()
    const full = client(p.token)
    const ops = unique('ops')
    const id = unique('id')
    const { message } = await full.post('/messages', { channel: ops, text: 'secret v1', id })
    await client((await person()).token).post(`/messages/${message.id}/reactions`, { emoji: 'eyes' })
    // Unnarrowed, the replay answers the post.
    const again = await full.post('/messages', { channel: ops, text: 'anything', id })
    expect(again.message.id).toBe(message.id)
    // Narrowed away from the channel: as a fresh post there would be, 403.
    const devOnly = client(p.token, MOUNT, { 'x-board-can': 'dev/=read,post' })
    expect(await refusal(await devOnly.call('POST', '/messages', { channel: ops, text: 'x', id }))).toEqual([
      403,
      'forbidden',
    ])
    // Narrowed to post without read: the id is taken, and the post isn't shown.
    const postOnly = client(p.token, MOUNT, { 'x-board-can': `${ops}=post` })
    const blindReplay = await postOnly.call('POST', '/messages', { channel: ops, text: 'x', id })
    expect(await refusal(blindReplay)).toEqual([409, 'duplicate_id'])
  })

  it('a reply replay needs to read the thread, and a task replay to post in its channel', async () => {
    const p = await person()
    const full = client(p.token)
    const ops = unique('ops')
    const { message: root } = await full.post('/messages', { channel: ops, text: 'root' })
    const replyId = unique('reply')
    await full.post('/messages', { re: String(root.id), text: 'reply secret', id: replyId })
    const taskId = unique('task')
    await full.post('/tasks', { channel: ops, text: 'task secret', id: taskId })
    const narrowed = client(p.token, MOUNT, { 'x-board-can': 'dev/=read,post,label' })
    const reply = await narrowed.call('POST', '/messages', { re: String(root.id), text: 'x', id: replyId })
    expect(await refusal(reply)).toEqual([404, 'message_not_found'])
    const task = await narrowed.call('POST', '/tasks', { channel: ops, text: 'x', id: taskId })
    expect(await refusal(task)).toEqual([403, 'forbidden'])
  })

  it("a reply replay into a thread it lost answers 404 for any message there, so it can't map the thread", async () => {
    const p = await person()
    const full = client(p.token)
    const ops = unique('ops')
    const { message: root } = await full.post('/messages', { channel: ops, text: 'root' })
    const replyId = unique('reply')
    await full.post('/messages', { re: String(root.id), text: 'mine', id: replyId })
    const { message: later } = await full.post('/messages', { re: String(root.id), text: 'later' })
    const { message: elsewhere } = await full.post('/messages', { channel: ops, text: 'another thread' })
    const narrowed = client(p.token, MOUNT, { 'x-board-can': 'dev/=read,post,label' })
    for (const re of [root.id, later.id, elsewhere.id]) {
      const res = await narrowed.call('POST', '/messages', { re: String(re), text: 'x', id: replyId })
      expect(await refusal(res), String(re)).toEqual([404, 'message_not_found'])
    }
  })

  it('an admin narrowing the principal stops replays too', async () => {
    const p = await person()
    const ops = unique('ops')
    const id = unique('id')
    await client(p.token).post('/messages', { channel: ops, text: 'before narrowing', id })
    const changed = await admin(`/people/${p.principal.handle}`, { can: { 'dev/': 'all' } })
    expect(changed.status).toBe(200)
    const res = await client(p.token).call('POST', '/messages', { channel: ops, text: 'x', id })
    expect(await refusal(res)).toEqual([403, 'forbidden'])
  })

  it('a blind post (post without read) still replays to its author', async () => {
    const p = await person(undefined, { can: { '*': ['read', 'post'], drop: ['post'] } })
    const c = client(p.token)
    const id = unique('id')
    const { message } = await c.post('/messages', { channel: 'drop', text: 'into the box', id })
    const again = await c.post('/messages', { channel: 'drop', text: 'into the box', id })
    expect(again.message.id).toBe(message.id)
  })
})

describe('uploads', () => {
  it('once posted, a file is as readable as its message, for its uploader too', async () => {
    const p = await person()
    const full = client(p.token)
    const ops = unique('ops')
    const res = await upload(p.token, 'AWS_SECRET=xyz')
    const { attachment } = (await res.json()) as { attachment: { id: string } }
    const narrowed = client(p.token, MOUNT, { 'x-board-can': 'dev/=read,post' })
    // Not posted yet: its uploader reads it, narrowed or not.
    expect((await narrowed.call('GET', `/attachments/${attachment.id}`)).status).toBe(200)
    const { message } = await full.post('/messages', {
      channel: ops,
      text: 'creds',
      attachments: [attachment.id],
    })
    expect((await full.call('GET', `/attachments/${attachment.id}`)).status).toBe(200)
    expect(await refusal(await narrowed.call('GET', `/attachments/${attachment.id}`))).toEqual([
      404,
      'attachment_not_found',
    ])
    // Nor can it carry the file into a channel it does read.
    const carried = await narrowed.call('POST', '/messages', {
      channel: 'dev/leak',
      text: 'here',
      attachments: [attachment.id],
    })
    expect(await refusal(carried)).toEqual([400, 'invalid_request'])
    // A deleted message drops its files: its uploader reads them again, as before.
    await full.post(`/messages/${message.id}/delete`, {})
    expect((await narrowed.call('GET', `/attachments/${attachment.id}`)).status).toBe(200)
  })

  it('a blind poster attaches its own posted file again where it posts blind: posts, batches, schedule sends', async () => {
    const p = await person(undefined, { can: { '*': ['read', 'post'], drop: ['post'] } })
    const c = client(p.token)
    const res = await upload(p.token, 'report')
    const { attachment } = (await res.json()) as { attachment: { id: string } }
    const files = [attachment.id]
    await c.post('/messages', { channel: 'drop', text: 'first', attachments: files })
    expect(
      (await c.call('POST', '/messages', { channel: 'drop', text: 'again', attachments: files })).status,
    ).toBe(201)
    const batch = await c.call('POST', '/tasks/batch', {
      channel: 'drop',
      tasks: [
        { text: 'a', attachments: files },
        { text: 'b', attachments: files },
      ],
    })
    expect(batch.status).toBe(201)
    const { schedule } = await c.post('/schedules', {
      channel: 'drop',
      text: 'weekly',
      every: '1h',
      attachments: files,
    })
    for (let send = 1; send <= 2; send++) {
      await runInDurableObject(board(), async (_do, state) => {
        state.storage.sql.exec(
          'UPDATE schedules SET next_at = ? WHERE id = ?',
          Date.now() - 1000,
          Number(schedule.id.slice(1)),
        )
      })
      expect(await runDurableObjectAlarm(board())).toBe(true)
    }
    const [row] = (await c.get(`/schedules?by=me&all=true`)).schedules.filter(
      (s: { id: string }) => s.id === schedule.id,
    )
    expect(row).toMatchObject({ sent: 2, state: 'pending' })
    // Into a channel it reads, a posted file still needs to be readable where it is: it isn't, here.
    const out = await c.call('POST', '/messages', {
      channel: unique('pub'),
      text: 'copy',
      attachments: files,
    })
    expect(await refusal(out)).toEqual([400, 'invalid_request'])
  })

  it("can't carry a file it lost out through a blind channel to a credential that reads there", async () => {
    const p = await person()
    const full = client(p.token)
    const ops = unique('ops')
    const box = unique('box')
    const res = await upload(p.token, 'AWS_SECRET=xyz')
    const { attachment } = (await res.json()) as { attachment: { id: string } }
    await full.post('/messages', { channel: ops, text: 'creds', attachments: [attachment.id] })
    const carrier = client(p.token, MOUNT, { 'x-board-can': `${box}=post` })
    const carried = await carrier.call('POST', '/messages', {
      channel: box,
      text: 'drop',
      attachments: [attachment.id],
    })
    expect(await refusal(carried)).toEqual([400, 'invalid_request'])
    const reader = client(p.token, MOUNT, { 'x-board-can': `${box}=read` })
    expect(await refusal(await reader.call('GET', `/attachments/${attachment.id}`))).toEqual([
      404,
      'attachment_not_found',
    ])
  })
})
