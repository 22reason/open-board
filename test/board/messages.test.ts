import { describe, expect, it } from 'vitest'
import { client, person, refusal, unique } from './helpers'

const ids = (list: { id: string }[]) => list.map((m) => m.id)

describe('posting and reading', () => {
  it('posts a root and replies, and reads the thread around any message', async () => {
    const c = client((await person()).token)
    const channel = unique('msg')
    const { message: root } = await c.post('/messages', { channel, text: 'root', labels: { kind: 'bug' } })
    expect(root).toMatchObject({
      channel,
      text: 'root',
      re: null,
      replyTo: null,
      thread: root.id,
      labels: { kind: 'bug' },
      noSync: false,
      origin: null,
      from: null,
      deleted: false,
      undelivered: {},
      links: [],
      blocks: [],
      attachments: [],
      revision: Number(root.id),
    })
    expect(root.author).toMatchObject({ kind: 'person', verified: true })
    expect(root.by.profile).toBeNull()
    const { message: r1 } = await c.post('/messages', { re: root.id, text: 'one' })
    const { message: r2 } = await c.post('/messages', { re: r1.id, text: 'two', noSync: true })
    expect(r2).toMatchObject({ re: root.id, replyTo: r1.id, noSync: true })

    const whole = await c.get(`/messages/${r2.id}`)
    expect(whole.message.id).toBe(root.id)
    expect(ids(whole.replies)).toEqual([r1.id, r2.id])
    expect(whole.schedules).toEqual([])
    expect(ids((await c.get(`/messages/${root.id}?after=${r1.id}`)).replies)).toEqual([r2.id])
    expect(ids((await c.get(`/messages/${root.id}?after=${root.id}&limit=1`)).replies)).toEqual([r1.id])
    expect(ids((await c.get(`/messages/${root.id}?limit=1`)).replies)).toEqual([r2.id])
  })

  it('reads one channel oldest first, on from its cursor, and its newest by limit', async () => {
    const c = client((await person()).token)
    const channel = unique('ch')
    const start = (await c.get(`/messages?channel=${channel}&limit=1`)).cursor
    const posted: string[] = []
    for (const n of [1, 2, 3]) posted.push((await c.post('/messages', { channel, text: `m${n}` })).message.id)
    const one = await c.get(`/messages?channel=${channel}&after=${start}&limit=1`)
    expect(ids(one.messages)).toEqual([posted[0]])
    const rest = await c.get(`/messages?channel=${channel}&after=${one.cursor}&limit=500`)
    expect(ids(rest.messages)).toEqual(posted.slice(1))
    expect(ids((await c.get(`/messages?channel=${channel}&limit=2`)).messages)).toEqual(posted.slice(1))
    expect(await refusal(await c.call('GET', `/messages?channel=${channel}/`))).toEqual([
      400,
      'invalid_request',
    ])
    expect(await refusal(await c.call('GET', `/messages?channel=${channel}&label=x`))).toEqual([
      400,
      'invalid_request',
    ])
  })

  it('posts once for a client ID, finds it, and refuses it to anyone else', async () => {
    const ada = await person()
    const bob = await person()
    const a = client(ada.token)
    const channel = unique('idem')
    const id = unique('client')
    const first = (await a.post('/messages', { channel, text: 'once', id })).message
    expect((await a.post('/messages', { channel, text: 'once', id })).message.id).toBe(first.id)
    expect((await a.get(`/posts/${encodeURIComponent(id)}`)).message.id).toBe(first.id)
    expect(await refusal(await a.call('GET', '/posts/never-posted'))).toEqual([404, 'post_not_found'])
    expect(await refusal(await client(bob.token).call('GET', `/posts/${id}`))).toEqual([
      404,
      'post_not_found',
    ])
    expect(
      await refusal(await client(bob.token).call('POST', '/messages', { channel, text: 'x', id })),
    ).toEqual([409, 'duplicate_id'])
    expect(
      await refusal(await a.call('POST', '/messages', { channel: `${channel}-b`, text: 'x', id })),
    ).toEqual([409, 'duplicate_id'])
    const key = `key:${ada.principal.id}:${'a'.repeat(32)}`
    expect((await a.call('POST', '/messages', { channel, text: 'k', id: key })).status).toBe(201)
    expect(
      await refusal(await a.call('POST', '/messages', { channel, text: 'k', id: 'key:ob:user:zed:1' })),
    ).toEqual([400, 'invalid_request'])
  })

  it('settles a handle one actor has into a mention, and keeps one no one has', async () => {
    const ada = await person()
    const c = client(ada.token)
    const channel = unique('mention')
    await c.post('/messages', { channel, text: 'first, so ada is an actor' })
    const nobody = unique('nobody')
    const res = await c.post('/messages', {
      channel,
      text: `hi @${ada.principal.handle} and @${nobody} \`@x\``,
    })
    expect(res.message.text).toBe(`hi @[${ada.principal.id}] and @${nobody} \`@x\``)
    expect(res.mentions).toEqual([
      {
        written: `@${ada.principal.handle}`,
        actor: { id: ada.principal.id, handle: ada.principal.handle, name: ada.principal.handle },
        candidates: [],
      },
      { written: `@${nobody}`, actor: null, candidates: [] },
    ])
    const found = await c.get(`/threads?channel=${channel}&mentions=${ada.principal.handle}`)
    expect(found.threads.map((t: { message: { id: string } }) => t.message.id)).toEqual([res.message.id])
  })
})

describe('changing messages', () => {
  it('raises version on edit, reaction, and label; revision only on edit and delete', async () => {
    const c = client((await person()).token)
    const { message } = await c.post('/messages', { channel: unique('ver'), text: 'v' })
    const read = async () => (await c.get(`/messages/${message.id}`)).message
    await c.post(`/messages/${message.id}/reactions`, { emoji: ':+1:' })
    const reacted = await read()
    expect(reacted.version).toBeGreaterThan(message.version)
    expect(reacted.reactions).toEqual({ thumbs_up: [message.by.actor] })
    expect(reacted.revision).toBe(message.revision)
    await c.post(`/messages/${message.id}/labels`, { set: { state: 'open' } })
    const labeled = await read()
    expect(labeled.version).toBeGreaterThan(reacted.version)
    await c.post(`/messages/${message.id}/edit`, { text: 'v2', revision: labeled.revision })
    const edited = await read()
    expect(edited).toMatchObject({ text: 'v2' })
    expect(edited.revision).toBeGreaterThan(labeled.revision)
    expect(edited.editedAt).not.toBeNull()
    expect(
      await refusal(
        await c.call('POST', `/messages/${message.id}/edit`, { text: 'x', revision: labeled.revision }),
      ),
    ).toEqual([409, 'revision_conflict'])
    await c.post(`/messages/${message.id}/reactions`, { emoji: 'thumbs_up', remove: true })
    expect((await read()).reactions).toEqual({})
  })

  it('leaves a tombstone without labels or reactions, and refuses changes to it', async () => {
    const c = client((await person()).token)
    const channel = unique('tomb')
    const { message } = await c.post('/messages', { channel, text: 'bye', labels: { t: 'x' } })
    await c.post(`/messages/${message.id}/reactions`, { emoji: 'eyes' })
    await c.post(`/messages/${message.id}/delete`, {})
    const gone = (await c.get(`/messages/${message.id}`)).message
    expect(gone).toMatchObject({ deleted: true, text: '', labels: {}, reactions: {} })
    expect(await refusal(await c.call('POST', `/messages/${message.id}/edit`, { text: 'x' }))).toEqual([
      400,
      'message_deleted',
    ])
    expect(
      await refusal(
        await c.call('POST', `/messages/${message.id}/edit`, { text: 'x', revision: message.revision }),
      ),
    ).toEqual([409, 'revision_conflict'])
    expect((await c.call('POST', `/messages/${message.id}/delete`, {})).status).toBe(200)
    expect((await c.get(`/threads?channel=${channel}&label=t`)).threads).toEqual([])
  })

  it('checks label writes: if, board., and set with unset', async () => {
    const c = client((await person()).token)
    const { message } = await c.post('/messages', { channel: unique('lab'), text: 'l' })
    const label = (body: unknown) => c.call('POST', `/messages/${message.id}/labels`, body)
    expect((await label({ set: { owner: 'a' }, if: { owner: null } })).status).toBe(200)
    const conflict = await label({ set: { owner: 'b' }, if: { owner: null } })
    expect(conflict.status).toBe(409)
    expect(((await conflict.json()) as { error: { message: string } }).error.message).toBe('owner is set')
    expect(await refusal(await label({ set: { owner: 'b' }, if: { owner: 'z' } }))).toEqual([
      409,
      'label_conflict',
    ])
    expect(await refusal(await label({ set: { 'board.task': 'ready' } }))).toEqual([400, 'reserved_label'])
    expect(await refusal(await label({ unset: ['board.task'] }))).toEqual([400, 'reserved_label'])
    expect(await refusal(await label({ set: { a: '1' }, unset: ['a'] }))).toEqual([400, 'invalid_request'])
    expect(await refusal(await label({}))).toEqual([400, 'invalid_request'])
    expect((await label({ unset: ['owner'], if: { owner: 'a', 'board.task': null } })).status).toBe(200)
    expect(
      await refusal(
        await c.call('POST', '/messages', { channel: unique('r'), text: 'x', labels: { 'board.x': '1' } }),
      ),
    ).toEqual([400, 'reserved_label'])
  })

  it('lets a profile change only its own messages, and its principal all of them', async () => {
    const { token } = await person()
    const channel = unique('own')
    const me = client(token)
    const fx = client(token, undefined, { 'x-board-profile': 'fx' })
    const other = client(token, undefined, { 'x-board-profile': 'other' })
    const mine = (await fx.post('/messages', { channel, text: 'fx' })).message
    const theirs = (await other.post('/messages', { channel, text: 'other' })).message
    const principal = (await me.post('/messages', { channel, text: 'me' })).message
    expect(mine.author).toMatchObject({
      kind: 'agent',
      name: 'fx',
      via: { name: mine.by.principal.split(':')[2] },
    })
    expect(mine.author.avatar).toMatch(/\/api\/board\/avatars\/fx$/)
    expect((await fx.call('POST', `/messages/${mine.id}/edit`, { text: 'fx2' })).status).toBe(200)
    expect(await refusal(await fx.call('POST', `/messages/${theirs.id}/edit`, { text: 'no' }))).toEqual([
      403,
      'forbidden',
    ])
    expect(await refusal(await fx.call('POST', `/messages/${principal.id}/delete`, {}))).toEqual([
      403,
      'forbidden',
    ])
    await me.post(`/messages/${theirs.id}/edit`, { text: 'by principal' })
    const edited = (await me.get(`/messages/${theirs.id}`)).message
    expect(edited.by.actor).toBe(theirs.by.actor)
    expect((await me.call('POST', `/messages/${mine.id}/delete`, {})).status).toBe(200)
  })
})

describe('lists', () => {
  it('lists channels by path a page at a time, under a prefix, and creates one once', async () => {
    const c = client((await person()).token)
    const base = unique('chs')
    for (const sub of ['a', 'b', 'c']) await c.post('/messages', { channel: `${base}/${sub}`, text: sub })
    const seen: string[] = []
    let after: string | null = null
    do {
      const page: { channels: { path: string }[]; next: string | null } = await c.get(
        `/channels?prefix=${base}&limit=1${after ? `&after=${after}` : ''}`,
      )
      seen.push(...page.channels.map((ch) => ch.path))
      after = page.next
    } while (after)
    expect(seen).toEqual([`${base}/a`, `${base}/b`, `${base}/c`])
    const made = await c.call('POST', '/channels', { path: `${base}/new` })
    expect(made.status).toBe(201)
    expect(await made.json()).toMatchObject({ created: true, channel: { path: `${base}/new`, messages: 0 } })
    expect(await c.post('/channels', { path: `${base}/a` })).toMatchObject({ created: false })
    expect(await refusal(await c.call('POST', '/channels', { path: 'Not A Channel' }))).toEqual([
      400,
      'invalid_request',
    ])
    expect(await refusal(await c.call('POST', '/channels', { path: 'x', private: true }))).toEqual([
      400,
      'invalid_request',
    ])
  })

  it('pages threads back by older, each once, and refuses before with after', async () => {
    const c = client((await person()).token)
    const channel = unique('page')
    const posted: string[] = []
    for (let n = 0; n < 5; n++)
      posted.push((await c.post('/messages', { channel, text: `t${n}` })).message.id)
    // A reply moves its thread to the newest.
    await c.post('/messages', { re: posted[0], text: 'bump' })
    const first = await c.get(`/threads?channel=${channel}&limit=2`)
    expect(first.threads.map((t: { message: { id: string } }) => t.message.id)).toEqual([
      posted[4],
      posted[0],
    ])
    expect(first.threads[1].replies).toBe(1)
    const seen = first.threads.map((t: { message: { id: string } }) => t.message.id)
    for (let older = first.older; older !== null; ) {
      const page = await c.get(`/threads?channel=${channel}&limit=2&before=${older}`)
      seen.unshift(...page.threads.map((t: { message: { id: string } }) => t.message.id))
      older = page.older
    }
    expect(seen).toEqual([posted[1], posted[2], posted[3], posted[4], posted[0]])
    expect(
      await refusal(await c.call('GET', `/threads?channel=${channel}&before=${first.older}&after=1`)),
    ).toEqual([400, 'invalid_request'])
    expect(await refusal(await c.call('GET', `/threads?channel=${channel}&before=junk`))).toEqual([
      400,
      'invalid_cursor',
    ])
    const after = await c.get(`/threads?channel=${channel}&after=${posted[2]}`)
    expect(after.threads.map((t: { message: { id: string } }) => t.message.id)).toEqual([
      posted[3],
      posted[4],
      posted[0],
    ])
  })

  it('finds threads by text in any message, in any case, % and _ as themselves, and under a subtree', async () => {
    const c = client((await person()).token)
    const channel = unique('search')
    const literal = (await c.post('/messages', { channel, text: 'Deploy FAILED at 100% on a_b' })).message
    const look = (
      await c.post('/messages', { channel: `${channel}/sub`, text: 'deploy failed at 1000 on axb' })
    ).message
    await c.post('/messages', { re: look.id, text: 'Crème Brûlée' })
    const found = async (q: string) =>
      (await c.get(`/threads?channel=${channel}/&text=${encodeURIComponent(q)}`)).threads.map(
        (t: { message: { id: string } }) => t.message.id,
      )
    expect(await found('DEPLOY failed')).toEqual([literal.id, look.id])
    expect(await found('100%')).toEqual([literal.id])
    expect(await found('a_b')).toEqual([literal.id])
    expect(await found('crème BRÛLÉE')).toEqual([look.id])
    await c.post(`/messages/${look.id}/edit`, { text: 'deploy fixed' })
    expect(await found('1000')).toEqual([])
  })

  it('lists actors, me included, and answers /me', async () => {
    const ada = await person()
    const c = client(ada.token)
    await c.post('/messages', { channel: unique('act'), text: 'hi' })
    const { actors } = await c.get('/actors')
    expect(actors.some((a: { id: string }) => a.id === ada.principal.id)).toBe(true)
    expect(await c.get('/me')).toMatchObject({
      actor: ada.principal.id,
      principal: ada.principal.id,
      kind: 'person',
      profile: null,
      expiresAt: null,
      can: { '*': ['read', 'post', 'react', 'label', 'sync', 'manage'] },
    })
  })
})

describe('errors and what the board does not keep', () => {
  it('answers the protocol codes', async () => {
    const c = client((await person()).token)
    const cases: [string, string, unknown, [number, string]][] = [
      ['GET', '/messages/no-such-message', undefined, [404, 'message_not_found']],
      ['GET', '/messages/99999999', undefined, [404, 'message_not_found']],
      ['POST', '/messages', { channel: 'Not A Channel', text: 'x' }, [400, 'invalid_request']],
      ['POST', '/messages', { channel: 'a', re: '1', text: 'x' }, [400, 'invalid_request']],
      ['POST', '/messages', { channel: 'a', text: '' }, [400, 'invalid_request']],
      ['POST', '/messages', { channel: 'a', text: 'x'.repeat(10_001) }, [400, 'text_too_long']],
      ['POST', '/messages', { channel: 'a', text: 'x', bogus: 1 }, [400, 'invalid_request']],
      ['POST', '/messages', { channel: 'a', text: 'x', attachments: ['abc'] }, [400, 'invalid_request']],
      ['GET', '/events?after=abc', undefined, [400, 'invalid_cursor']],
      ['GET', '/events?after=999999999', undefined, [400, 'invalid_cursor']],
      ['GET', '/events?all=maybe', undefined, [400, 'invalid_request']],
      ['GET', '/events?last=5&after=1', undefined, [400, 'invalid_request']],
      ['GET', '/nope', undefined, [404, 'not_found']],
      ['POST', '/tasks', { channel: 'a' }, [400, 'invalid_request']],
      ['POST', '/tasks/99999999/claim', {}, [404, 'message_not_found']],
      ['POST', '/schedules', {}, [400, 'invalid_request']],
      ['GET', '/schemas/nope', undefined, [400, 'invalid_schema_id']],
      [
        'POST',
        '/schemas',
        { name: 'git-commit', version: 2, schema: { type: 'object' } },
        [409, 'reserved_schema'],
      ],
      ['POST', '/schemas', { name: 'x', version: 1, schema: { type: 'string' } }, [400, 'invalid_schema']],
      ['POST', '/schemas', { name: 'Bad', version: 1, schema: { type: 'object' } }, [400, 'invalid_request']],
      ['POST', '/attachments/uploads', {}, [501, 'no_direct_uploads']],
      ['GET', '/grants', undefined, [501, 'no_grants']],
      ['POST', '/grants', { principals: [], can: { x: ['read'] } }, [501, 'no_grants']],
      ['POST', '/watchers', { watch: {}, url: 'https://x.example' }, [501, 'no_wake_by_url']],
      ['POST', '/watchers', { watch: {}, path: '/api/board' }, [501, 'no_wake_by_path']],
      ['GET', '/watchers/matches', undefined, [404, 'no_registration']],
      ['POST', '/sync/imports', {}, [403, 'forbidden']],
      ['GET', '/inbox/slack', undefined, [403, 'forbidden']],
      ['GET', '/sources/slack/read', undefined, [404, 'not_synced_here']],
      ['GET', '/links?url=x', undefined, [404, 'message_not_found']],
    ]
    for (const [method, path, body, want] of cases) {
      expect(await refusal(await c.call(method, path, body)), `${method} ${path}`).toEqual(want)
    }
    const narrowed = client(c.token, undefined, { 'x-board-can': '*=all;conformance/grants/secret/=' })
    expect(
      await refusal(
        await narrowed.call('POST', '/grants', { principals: [], can: { 'conformance/grants/': ['read'] } }),
      ),
    ).toEqual([403, 'forbidden'])
  })
})
