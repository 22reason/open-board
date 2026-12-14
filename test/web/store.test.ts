import { describe, expect, it } from 'vitest'
import { BoardStore, SETTLE_MS } from '../../web/src/store'
import { ADA, BOB, flush, httpError, makeStore, memoryKV, msg } from './helpers'

const posted = (m: ReturnType<typeof msg>, cursor = String(m.id), post?: string) => ({
  t: 'event' as const,
  event: { cursor, type: 'message.posted', createdAt: m.createdAt, payload: {}, message: m as never },
  ...(post ? { post } : {}),
})

const changed = (type: string, m: ReturnType<typeof msg>, cursor: string) => ({
  t: 'event' as const,
  event: { cursor, type, createdAt: m.createdAt, payload: {}, message: m as never },
})

describe('server truth', () => {
  it('keeps the higher version and ignores equal or older ones', () => {
    const { store } = makeStore()
    expect(store.upsert(msg({ id: '5', version: 5, text: 'v5' }))).toBe('new')
    expect(store.upsert(msg({ id: '5', version: 7, text: 'v7' }))).toBe('updated')
    expect(store.upsert(msg({ id: '5', version: 6, text: 'v6' }))).toBe('stale')
    expect(store.upsert(msg({ id: '5', version: 7, text: 'v7 again' }))).toBe('stale')
    expect(store.view('5')?.text).toBe('v7')
  })

  it('moves the cursor on start, tick and event frames', () => {
    const { store } = makeStore()
    store.onFrame({ t: 'start', cursor: '10' })
    expect(store.cursor).toBe('10')
    store.onFrame({ t: 'tick', cursor: '12' })
    expect(store.cursor).toBe('12')
    store.onFrame(posted(msg({ id: '13' })))
    expect(store.cursor).toBe('13')
  })

  it('counts a live reply into its thread summary once, and a deleted reply out', () => {
    const { store } = makeStore()
    store.applyThreads('dev', {
      threads: [{ message: msg({ id: '1' }) as never, replies: 1, last: msg({ id: '2', re: '1' }) as never }],
      older: null,
    })
    store.onFrame(posted(msg({ id: '3', re: '1' })))
    store.onFrame(posted(msg({ id: '3', re: '1' }))) // a replay after reconnect
    let row = store.channelThreads('dev')[0]!
    expect(row.summary.replies).toBe(2)
    expect(row.summary.last).toBe('3')
    store.onFrame(changed('message.deleted', msg({ id: '3', re: '1', deleted: true, version: 9 }), '9'))
    row = store.channelThreads('dev')[0]!
    expect(row.summary.replies).toBe(1)
  })

  it('does not count a reply older than the summary it already has', () => {
    const { store } = makeStore()
    store.applyThreads('dev', {
      threads: [{ message: msg({ id: '1' }) as never, replies: 2, last: msg({ id: '4', re: '1' }) as never }],
      older: null,
    })
    store.onFrame(posted(msg({ id: '3', re: '1' })))
    expect(store.channelThreads('dev')[0]!.summary.replies).toBe(2)
  })

  it('orders channel threads by latest activity and adds channels it learns of', () => {
    const { store } = makeStore()
    store.onFrame(posted(msg({ id: '1' })))
    store.onFrame(posted(msg({ id: '2' })))
    store.onFrame(posted(msg({ id: '3', re: '1' })))
    expect(store.channelThreads('dev').map((r) => r.root.id)).toEqual(['1', '2'])
    store.onFrame(posted(msg({ id: '4', channel: 'www/production' })))
    expect(store.channels.value.map((c) => c.path)).toEqual(['dev', 'www/production'])
  })
})

describe('optimistic posts', () => {
  it('renders a post at once under its client id, marked sending', () => {
    const { store, net } = makeStore()
    const id = store.post({ channel: 'dev', text: 'hello' })
    expect(id).toMatch(/^key:ob:user:ada:[0-9a-f]{32}$/)
    const rows = store.channelThreads('dev')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.root).toMatchObject({ key: id, text: 'hello', pending: 'sending' })
    const call = net.take()
    expect(call).toMatchObject({
      method: 'POST',
      path: '/messages',
      body: { channel: 'dev', text: 'hello', id },
    })
  })

  it('201 first: the answer confirms it, the echo after it is a no-op', async () => {
    const { store, net } = makeStore()
    const id = store.post({ channel: 'dev', text: 'hello' })
    const server = msg({ id: '42', text: 'hello' })
    net.take().resolve({ message: server })
    await flush()
    expect(store.outbox.value).toHaveLength(0)
    const before = store.rev.value
    store.onFrame(posted(server, '42', id))
    expect(store.rev.value).toBe(before)
    const rows = store.channelThreads('dev')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.root).toMatchObject({ id: '42', key: id })
    expect(rows[0]!.root.pending).toBeUndefined()
  })

  it('echo first: the live frame confirms it, the 201 after it is a no-op', async () => {
    const { store, net } = makeStore()
    const id = store.post({ channel: 'dev', text: 'hello' })
    const server = msg({ id: '42', text: 'hello' })
    store.onFrame(posted(server, '42', id))
    expect(store.outbox.value).toHaveLength(0)
    expect(store.channelThreads('dev').map((r) => r.root.key)).toEqual([id])
    net.take().resolve({ message: server })
    await flush()
    expect(store.channelThreads('dev')).toHaveLength(1)
    expect(store.view(id)?.id).toBe('42')
  })

  it('retries a network failure with the same id after a backoff', async () => {
    const { store, net, time } = makeStore()
    const id = store.post({ channel: 'dev', text: 'hello' })
    net.take().reject(httpError(0, 'network', 'offline'))
    await flush()
    expect(store.outbox.value[0]).toMatchObject({ status: 'queued' })
    expect(store.view(id)?.pending).toBe('sending')
    expect(net.calls).toHaveLength(0)
    time.advance(500)
    const again = net.take()
    expect((again.body as { id: string }).id).toBe(id)
    again.resolve({ message: msg({ id: '42', text: 'hello' }) })
    await flush()
    expect(store.outbox.value).toHaveLength(0)
  })

  it('reads back a post whose retry raced its first attempt (409 duplicate_id)', async () => {
    const { store, net } = makeStore()
    const id = store.post({ channel: 'dev', text: 'hello' })
    net.take().reject(httpError(409, 'duplicate_id', 'id already used'))
    await flush()
    const read = net.take()
    expect(read).toMatchObject({ method: 'GET', path: `/posts/${encodeURIComponent(id)}` })
    read.resolve({ message: msg({ id: '42', text: 'hello' }) })
    await flush()
    expect(store.outbox.value).toHaveLength(0)
    expect(store.view(id)?.id).toBe('42')
  })

  it('marks a refused post failed with the board error, and retry resends the same id', async () => {
    const { store, net } = makeStore()
    const id = store.post({ channel: 'dev', text: 'x'.repeat(10) })
    net.take().reject(httpError(403, 'forbidden', 'post is not allowed in dev'))
    await flush()
    expect(store.view(id)).toMatchObject({ pending: 'failed', error: 'post is not allowed in dev' })
    store.retry(id)
    expect((net.take().body as { id: string }).id).toBe(id)
  })

  it('sends one op at a time per thread, and threads in parallel', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '1' }))
    store.upsert(msg({ id: '2' }))
    store.post({ re: '1', text: 'a' })
    store.post({ re: '1', text: 'b' })
    store.post({ re: '2', text: 'c' })
    expect(net.calls.map((c) => (c.body as { text: string }).text)).toEqual(['a', 'c'])
    net
      .take((c) => (c.body as { text: string }).text === 'a')
      .resolve({ message: msg({ id: '10', re: '1', text: 'a' }) })
    await flush()
    expect(net.calls.map((c) => (c.body as { text: string }).text)).toEqual(['c', 'b'])
  })

  it('a reply to a thread still pending waits for it and then names the server id', async () => {
    const { store, net } = makeStore()
    const root = store.post({ channel: 'dev', text: 'root' })
    store.post({ re: root, text: 'reply' })
    expect(net.calls).toHaveLength(1)
    expect(store.thread(root).map((m) => m.text)).toEqual(['root', 'reply'])
    net.take().resolve({ message: msg({ id: '50', text: 'root' }) })
    await flush()
    const reply = net.take()
    expect(reply.body).toMatchObject({ re: '50', text: 'reply' })
  })

  it('keeps unsent posts across reloads and resends them with the same id', () => {
    const storage = memoryKV()
    const first = makeStore({ storage })
    const id = first.store.post({ channel: 'dev', text: 'survives' })
    expect(storage.data.size).toBe(1)
    const second = makeStore({ storage })
    expect(second.store.channelThreads('dev')[0]!.root.key).toBe(id)
    expect((second.net.take().body as { id: string }).id).toBe(id)
  })
})

describe('overlays', () => {
  it('shows a reaction at once and drops it when the board refuses, with its error', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '7' }))
    store.react('7', 'eyes')
    expect(store.view('7')?.reactions).toEqual({ eyes: [ADA.actor] })
    net.take().reject(httpError(403, 'forbidden', 'react is not allowed in dev'))
    await flush()
    expect(store.view('7')?.reactions).toEqual({})
    expect(store.msgs.get('7')?.reactions).toEqual({})
    expect(store.failures()).toHaveLength(1)
    expect(store.failures()[0]!.error).toBe('react is not allowed in dev')
  })

  it('toggles a reaction I already have into a remove', () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '7', reactions: { eyes: [BOB.id, ADA.actor] } }))
    store.react('7', 'eyes')
    expect(store.view('7')?.reactions).toEqual({ eyes: [BOB.id] })
    expect(net.take().body).toEqual({ emoji: 'eyes', remove: true })
  })

  it('keeps an acked edit until the event carrying it lands, then shows server truth', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '7', version: 7, revision: 7, text: 'old' }))
    store.edit('7', 'new @bob')
    expect(store.view('7')).toMatchObject({ text: 'new @bob', pending: 'sending' })
    const call = net.take()
    expect(call).toMatchObject({ path: '/messages/7/edit', body: { text: 'new @bob', revision: 7 } })
    call.resolve({ ok: true })
    await flush()
    expect(store.view('7')?.text).toBe('new @bob')
    // Someone else's reaction lands first: newer, but not the edit. The overlay stays.
    store.onFrame(changed('reaction.added', msg({ id: '7', version: 8, revision: 7, text: 'old' }), '8'))
    expect(store.view('7')?.text).toBe('new @bob')
    store.onFrame(
      changed('message.edited', msg({ id: '7', version: 9, revision: 9, text: 'new @[ob:user:bob]' }), '9'),
    )
    expect(store.view('7')?.text).toBe('new @[ob:user:bob]')
    expect(store.outbox.value).toHaveLength(0)
  })

  it('drops an acked overlay and rereads the thread when no event comes', async () => {
    const { store, net, time } = makeStore()
    store.upsert(msg({ id: '7', labels: {} }))
    store.label('7', { status: 'open' })
    expect(store.view('7')?.labels).toEqual({ status: 'open' })
    net.take().resolve({ ok: true })
    await flush()
    time.advance(SETTLE_MS)
    const read = net.take()
    expect(read).toMatchObject({ method: 'GET', path: '/messages/7' })
    read.resolve({ message: msg({ id: '7', version: 9, labels: { status: 'open' } }), replies: [] })
    await flush()
    expect(store.outbox.value).toHaveLength(0)
  })

  it('reverts a refused edit to server truth (409 revision_conflict)', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '7', text: 'theirs' }))
    store.edit('7', 'mine')
    net.take().reject(httpError(409, 'revision_conflict', 'edited since'))
    await flush()
    expect(store.view('7')?.text).toBe('theirs')
    expect(store.failures()[0]!.error).toBe('edited since')
  })

  it('applies a label write that answers the message', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '7', version: 7 }))
    store.label('7', undefined, ['status'])
    net.take().resolve({ message: msg({ id: '7', version: 8, labels: {} }) })
    await flush()
    expect(store.outbox.value).toHaveLength(0)
  })
})

describe('ownership', () => {
  it('lets a principal change what it or its profiles wrote, and a profile only its own', () => {
    const { store } = makeStore()
    const mine = msg({ id: '1' })
    const myAgent = {
      ...msg({ id: '2' }),
      by: { actor: 'ob:user:ada+fx', principal: ADA.principal, profile: 'fx' },
    }
    const bobs = msg({ id: '3' }, { actor: BOB.id, handle: 'bob' })
    expect([mine, myAgent, bobs].map((m) => store.isMine(m))).toEqual([true, true, false])
    const asProfile = new BoardStore('general', { api: {} as never, storage: null })
    asProfile.setMe({ ...ADA, actor: 'ob:user:ada+fx', profile: 'fx' })
    expect([mine, myAgent].map((m) => asProfile.isMine(m))).toEqual([false, true])
  })
})

describe('threads seen from birth', () => {
  it('keeps a reply in a thread whose root was opened while pending', async () => {
    const { store, net } = makeStore()
    const root = store.post({ channel: 'dev', text: 'root' })
    net.take().resolve({ message: msg({ id: '50', text: 'root' }) })
    await flush()
    store.post({ re: root, text: 'reply' })
    net.take().resolve({ message: msg({ id: '51', re: '50', text: 'reply' }) })
    await flush()
    expect(store.thread(root).map((m) => m.text)).toEqual(['root', 'reply'])
    expect(store.thread('50').map((m) => m.id)).toEqual(['50', '51'])
  })

  it('treats a root that arrives live as a complete, empty thread', () => {
    const { store } = makeStore()
    store.onFrame(posted(msg({ id: '60' })))
    store.onFrame(posted(msg({ id: '61', re: '60' })))
    expect(store.thread('60').map((m) => m.id)).toEqual(['60', '61'])
  })
})

describe('ops on a pending post', () => {
  it('shows a reaction on a post still sending, and sends it after the post, by server id', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '1' }))
    const reply = store.post({ re: '1', text: 'hi' })
    store.react(reply, 'rocket')
    expect(store.view(reply)?.reactions).toEqual({ rocket: [ADA.actor] })
    expect(net.calls).toHaveLength(1)
    net.take().resolve({ message: msg({ id: '9', re: '1', text: 'hi' }) })
    await flush()
    const react = net.take()
    expect(react).toMatchObject({ path: '/messages/9/reactions', body: { emoji: 'rocket' } })
    expect(store.view(reply)?.reactions).toEqual({ rocket: [ADA.actor] })
  })
})

describe('emoji names', () => {
  it('sends the canonical name the board will echo, so the overlay settles', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '7', version: 7 }))
    store.react('7', 'tada')
    expect(store.view('7')?.reactions).toEqual({ party: [ADA.actor] })
    expect(net.take().body).toEqual({ emoji: 'party' })
  })
})

describe('edits and deletes chain on revisions', () => {
  it('sends a second edit only after the first lands, at the revision it produced', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '5', version: 5, revision: 3, text: 'zero' }))
    store.edit('5', 'one')
    store.edit('5', 'two')
    const first = net.take()
    expect(first.body).toEqual({ text: 'one', revision: 3 })
    first.resolve({ ok: true })
    await flush()
    expect(net.calls).toHaveLength(0)
    store.onFrame(changed('message.edited', msg({ id: '5', version: 6, revision: 4, text: 'one' }), '6'))
    await flush()
    expect(net.take().body).toEqual({ text: 'two', revision: 4 })
  })

  it('chains a delete behind an edit the same way', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '5', version: 5, revision: 3 }))
    store.edit('5', 'one')
    store.remove('5')
    net.take().resolve({ ok: true })
    await flush()
    store.onFrame(changed('message.edited', msg({ id: '5', version: 6, revision: 4, text: 'one' }), '6'))
    await flush()
    expect(net.take()).toMatchObject({ path: '/messages/5/delete', body: { revision: 4 } })
  })

  it('rebases a retried edit on the current revision after 409 revision_conflict', async () => {
    const { store, net } = makeStore()
    store.upsert(msg({ id: '5', version: 5, revision: 3 }))
    store.edit('5', 'mine')
    net.take().reject(httpError(409, 'revision_conflict', 'edited since'))
    await flush()
    store.upsert(msg({ id: '5', version: 7, revision: 6, text: 'from another tab' }))
    store.retry(store.failures()[0]!.op.key)
    await flush()
    expect(net.take().body).toEqual({ text: 'mine', revision: 6 })
  })
})

describe('persisted ops after a reload', () => {
  it('targets the server id of a post that landed before the reload', async () => {
    const storage = memoryKV()
    const a = makeStore({ storage })
    a.store.upsert(msg({ id: '1' }))
    const reply = a.store.post({ re: '1', text: 'hi' })
    a.store.react(reply, 'eyes')
    a.net.take().resolve({ message: msg({ id: '9', re: '1', text: 'hi' }) })
    await flush()
    a.net.take().reject(httpError(503, 'unavailable', 'down'))
    await flush()
    const b = makeStore({ storage })
    await flush()
    expect(b.net.take()).toMatchObject({ path: '/messages/9/reactions', body: { emoji: 'eyes' } })
  })

  it('resolves a client id it has no alias for through GET /posts/:id', async () => {
    const storage = memoryKV()
    const key = 'key:ob:user:ada:00000000000000000000000000000000'
    storage.setItem(
      'ob:outbox:general:ob:user:ada',
      JSON.stringify([
        { op: { kind: 'react', key: 'op1:aa', id: key, emoji: 'eyes', remove: false }, status: 'queued' },
      ]),
    )
    const { net } = makeStore({ storage })
    await flush()
    const read = net.take()
    expect(read).toMatchObject({ method: 'GET', path: `/posts/${encodeURIComponent(key)}` })
    read.resolve({ message: msg({ id: '9' }) })
    await flush()
    expect(net.take()).toMatchObject({ path: '/messages/9/reactions' })
  })
})

describe('invalidate', () => {
  it('marks every cached channel list and thread for reload', () => {
    const { store } = makeStore()
    store.applyThreads('dev', { threads: [{ message: msg({ id: '1' }) as never, replies: 0, last: null }] })
    store.applyThreads('ops', {
      threads: [{ message: msg({ id: '2', channel: 'ops' }) as never, replies: 0, last: null }],
    })
    store.applyThread({ message: msg({ id: '1' }), replies: [] }, true)
    store.invalidate()
    expect([...store.lists.values()].map((l) => l.loaded)).toEqual([false, false])
    expect(store.threads.get('1')?.loaded).toBe(false)
    expect(store.channelThreads('ops')).toHaveLength(1) // cached rows still render
  })
})
