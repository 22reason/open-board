import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { type BoardDO, migrate, SCHEMA_VERSION } from '../../src/board/do'
import { admin, type Client, client, ORIGIN, person, refusal, unique } from './helpers'

/** A board of its own (rules are board-wide) and a person with manage at * on it. */
async function setup(): Promise<{ c: Client; name: string; mount: string }> {
  const name = unique('rules').toLowerCase()
  expect((await admin('/boards', { name })).status).toBe(201)
  const mount = `${ORIGIN}/api/boards/${name}`
  return { c: client((await person()).token, mount), name, mount }
}

interface Msg {
  id: string
  text: string
  labels: Record<string, string>
}
interface Rule {
  channel: string
  root: { task: string }
}

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; message: string } }).error

const note = { type: 'object', required: ['title'], properties: { title: { type: 'string' } } }
const block = (title = 't') => `\`\`\`json#note@1\n${JSON.stringify({ title })}\n\`\`\``

describe('rules', () => {
  it('sets, lists, replaces and deletes rules; manage at * only', async () => {
    const { c, mount } = await setup()
    expect(await c.get('/_ob/rules')).toEqual({ rules: [] })
    const { rule } = await c.post('/_ob/rules', { channel: 'inbox/', root: { task: 'held' } })
    expect(rule).toMatchObject({ channel: 'inbox/', root: { task: 'held', blocks: [], number: false } })
    expect(rule.by).toMatch(/^ob:user:/)
    await c.post('/_ob/rules', { channel: 'inbox/', root: { task: 'task' } })
    await c.post('/_ob/rules', { channel: '*', root: { number: true } })
    expect((await c.get('/_ob/rules')).rules.map((r: Rule) => [r.channel, r.root.task])).toEqual([
      ['*', 'any'],
      ['inbox/', 'task'],
    ])
    expect(await c.post('/_ob/rules/delete', { channel: 'inbox/' })).toEqual({ deleted: true })
    expect(await c.post('/_ob/rules/delete', { channel: 'inbox/' })).toEqual({ deleted: false })

    const narrow = client((await person(undefined, { can: { 'inbox/': 'all' } })).token, mount)
    expect(await refusal(await narrow.call('POST', '/_ob/rules', { channel: 'inbox/', root: {} }))).toEqual([
      403,
      'forbidden',
    ])
    expect(await refusal(await narrow.call('POST', '/_ob/rules/delete', { channel: '*' }))).toEqual([
      403,
      'forbidden',
    ])
    // Anyone reads the rules for channels they read, and no others.
    await c.post('/_ob/rules', { channel: 'hr/', root: { task: 'task' } })
    await c.post('/_ob/rules', { channel: 'inbox/lin', root: { task: 'task' } })
    expect((await narrow.get('/_ob/rules')).rules.map((r: Rule) => r.channel)).toEqual(['*', 'inbox/lin'])
    expect((await c.get('/_ob/rules')).rules.map((r: Rule) => r.channel)).toEqual(['*', 'hr/', 'inbox/lin'])

    expect(await refusal(await c.call('POST', '/_ob/rules', { channel: 'Bad/', root: {} }))).toEqual([
      400,
      'invalid_request',
    ])
    expect(
      await refusal(await c.call('POST', '/_ob/rules', { channel: 'x', root: { task: 'sometimes' } })),
    ).toEqual([400, 'invalid_request'])
    expect(
      await refusal(await c.call('POST', '/_ob/rules', { channel: 'x', root: { blocks: ['nope@1'] } })),
    ).toEqual([400, 'schema_not_found'])
  })

  it('changes nothing on a board without rules, and never checks replies', async () => {
    const { c } = await setup()
    const { message } = await c.post('/messages', { channel: 'inbox/lin', text: 'plain root' })
    expect(message.labels).toEqual({})
    await c.post('/_ob/rules', { channel: 'inbox/', root: { task: 'held', number: true } })
    // A reply under a root made before the rule, and the root's own edit, still go.
    await c.post('/messages', { re: message.id, text: 'a reply' })
    expect((await c.call('POST', `/messages/${message.id}/edit`, { text: 'edited' })).status).toBe(200)
  })

  it('refuses a root that breaks its channel rule, saying what to do', async () => {
    const { c } = await setup()
    await c.post('/_ob/schemas', { name: 'note', version: 1, schema: note })
    await c.post('/_ob/rules', { channel: 'inbox/', root: { task: 'held', blocks: ['note@1'] } })

    const post = await c.call('POST', '/messages', { channel: 'inbox/lin', text: block() })
    expect(post.status).toBe(400)
    expect(await errorOf(post)).toEqual({
      code: 'rule_failed',
      message:
        'roots in inbox/ are tasks created held with a note@1 block: make it with POST /tasks and hold: {kind, reason} (create_task with hold over MCP)',
    })
    const unheld = await errorOf(await c.call('POST', '/tasks', { channel: 'inbox/lin', text: block() }))
    expect(unheld.code).toBe('rule_failed')
    const bare = await errorOf(
      await c.call('POST', '/tasks', { channel: 'inbox', text: 'no block', hold: { reason: 'answer me' } }),
    )
    expect(bare.message).toBe(
      'roots in inbox/ are tasks created held with a note@1 block: put a ```json#note@1 block in the text',
    )
    const made = await c.post('/tasks', {
      channel: 'inbox/lin',
      text: block(),
      hold: { kind: 'decision', reason: 'answer me' },
    })
    expect(made.task.task).toMatchObject({
      state: 'blocked',
      blocked: { kind: 'decision', reason: 'answer me' },
    })

    // Replies are never checked; an edit of the root must keep a block.
    await c.post('/messages', { re: made.task.id, text: 'the answer, no block' })
    const edit = await errorOf(await c.call('POST', `/messages/${made.task.id}/edit`, { text: 'gone' }))
    expect(edit).toEqual({
      code: 'rule_failed',
      message:
        'roots in inbox/ are tasks created held with a note@1 block: keep a ```json#note@1 block in the text when you edit it',
    })
    expect((await c.call('POST', `/messages/${made.task.id}/edit`, { text: block('new') })).status).toBe(200)

    // A batch names the item; a schedule that would post a root is refused when it is made.
    const batch = await errorOf(
      await c.call('POST', '/tasks/batch', {
        channel: 'inbox/lin',
        tasks: [{ text: block(), hold: { reason: 'r' } }, { text: block() }],
      }),
    )
    expect(batch.code).toBe('rule_failed')
    expect(batch.message).toMatch(/^tasks\.1: roots in inbox\/ are tasks created held/)
    expect(
      await refusal(await c.call('POST', '/schedules', { channel: 'inbox/lin', text: block(), in: '1h' })),
    ).toEqual([400, 'rule_failed'])

    // An existing thread made a task must be held too.
    await c.post('/_ob/rules/delete', { channel: 'inbox/' })
    const plain = (await c.post('/messages', { channel: 'inbox/lin', text: block() })).message
    await c.post('/_ob/rules', { channel: 'inbox/', root: { task: 'held', blocks: ['note@1'] } })
    expect(await refusal(await c.call('POST', '/tasks', { re: plain.id }))).toEqual([400, 'rule_failed'])
    const held = await c.post('/tasks', { re: plain.id, hold: { reason: 'r' } })
    expect(held.task.task.state).toBe('blocked')
  })

  it('takes the most specific pattern: exact, then the longest subtree, then *', async () => {
    const { c } = await setup()
    await c.post('/_ob/rules', { channel: '*', root: { task: 'task' } })
    await c.post('/_ob/rules', { channel: 'inbox/', root: { task: 'held' } })
    await c.post('/_ob/rules', { channel: 'inbox/scratch', root: {} })
    const posted = async (channel: string) =>
      (await c.call('POST', '/messages', { channel, text: 'x' })).status
    const tasked = async (channel: string) => (await c.call('POST', '/tasks', { channel, text: 'x' })).status
    expect(await posted('general')).toBe(400)
    expect(await tasked('general')).toBe(201)
    // inbox/ covers inbox itself and everything under it.
    expect(await tasked('inbox')).toBe(400)
    expect(await tasked('inbox/a/b')).toBe(400)
    expect(await posted('inbox/scratch')).toBe(201)
    // An exact rule covers only its channel.
    expect(await tasked('inbox/scratch/deeper')).toBe(400)
    expect(await posted('inboxes')).toBe(400)
  })

  it('takes a bare schema name as any of its versions', async () => {
    const { c } = await setup()
    await c.post('/_ob/schemas', { name: 'note', version: 1, schema: note })
    await c.post('/_ob/schemas', { name: 'note', version: 2, schema: note })
    await c.post('/_ob/rules', { channel: 'n/', root: { blocks: ['note'] } })
    for (const v of [1, 2]) {
      const text = `\`\`\`json#note@${v}\n{"title":"x"}\n\`\`\``
      expect((await c.call('POST', '/messages', { channel: 'n/a', text })).status).toBe(201)
    }
    const res = await errorOf(await c.call('POST', '/messages', { channel: 'n/a', text: 'none' }))
    expect(res.message).toBe('roots in n/ carry a note block: put a ```json#note@<version> block in the text')
  })
})

describe('root.number', () => {
  it('numbers roots per channel with no gaps, in the post, and never again after a delete', async () => {
    const { c } = await setup()
    await c.post('/_ob/rules', { channel: 'tasks/', root: { task: 'task', number: true } })
    const n = async (channel: string) =>
      (await c.post('/tasks', { channel, text: 'x' })).task.labels['board.number']
    expect(await n('tasks/lin')).toBe('1')
    expect(await n('tasks/lin')).toBe('2')
    expect(await n('tasks/sto')).toBe('1')
    // A refused write takes no number.
    expect(await refusal(await c.call('POST', '/messages', { channel: 'tasks/lin', text: 'x' }))).toEqual([
      400,
      'rule_failed',
    ])
    const third = await c.post('/tasks', { channel: 'tasks/lin', text: 'x' })
    expect(third.task.labels['board.number']).toBe('3')
    // Replies get none; the number is the board's: no one sets or unsets it.
    const reply = await c.post('/messages', { re: third.task.id, text: 'r' })
    expect(reply.message.labels).toEqual({})
    expect(
      await refusal(await c.call('POST', `/messages/${third.task.id}/labels`, { unset: ['board.number'] })),
    ).toEqual([400, 'reserved_label'])
    expect(
      await refusal(
        await c.call('POST', '/tasks', { channel: 'tasks/lin', text: 'x', labels: { 'board.number': '9' } }),
      ),
    ).toEqual([400, 'reserved_label'])
    // Deleting the newest doesn't hand its number out again.
    await c.post(`/messages/${third.task.id}/delete`, {})
    expect(await n('tasks/lin')).toBe('4')
    // A batch numbers in order; the label filter finds one.
    const batch = await c.post('/tasks/batch', {
      channel: 'tasks/lin',
      tasks: [{ text: 'a' }, { text: 'b' }],
    })
    expect(batch.tasks.map((t: Msg) => t.labels['board.number'])).toEqual(['5', '6'])
    const found = await c.get('/tasks?channel=tasks/lin&label=board.number=5')
    expect(found.tasks.map((t: { message: Msg }) => t.message.id)).toEqual([batch.tasks[0].id])
    // The event log carries it, so a replay of the log rebuilds it.
    const { events } = await c.get(`/events?re=${batch.tasks[1].id}&last=10`)
    expect(events.find((e: { type: string }) => e.type === 'message.posted').payload.labels).toEqual({
      'board.number': '6',
    })
  })

  it('gives a retried POST with the same id the same number, and takes no second one', async () => {
    const { c } = await setup()
    await c.post('/_ob/rules', { channel: 'tasks/', root: { task: 'task', number: true } })
    const body = { channel: 'tasks/lin', text: 'once', id: 'retry-1', hold: { reason: 'r' } }
    const first = await c.call('POST', '/tasks', body)
    const again = await c.call('POST', '/tasks', body)
    expect([first.status, again.status]).toEqual([201, 201])
    type Made = { task: { id: string; labels: Record<string, string> } }
    const [a, b] = [(await first.json()) as Made, (await again.json()) as Made]
    expect(b.task.id).toBe(a.task.id)
    expect(b.task.labels['board.number']).toBe('1')
    expect(a.task.labels['board.number']).toBe('1')
    // A plain post's retry, and a batch's, too.
    await c.post('/_ob/rules', { channel: 'notes', root: { number: true } })
    const p1 = await c.post('/messages', { channel: 'notes', text: 'n', id: 'retry-2' })
    const p2 = await c.post('/messages', { channel: 'notes', text: 'n', id: 'retry-2' })
    expect([p1.message.labels['board.number'], p2.message.labels['board.number']]).toEqual(['1', '1'])
    const batch = { channel: 'tasks/lin', id: 'batch-1', tasks: [{ text: 'a' }, { text: 'b' }] }
    const b1 = await c.post('/tasks/batch', batch)
    const b2 = await c.post('/tasks/batch', batch)
    expect(b2.tasks.map((t: Msg) => t.labels['board.number'])).toEqual(['2', '3'])
    expect(b1.tasks.map((t: Msg) => t.id)).toEqual(b2.tasks.map((t: Msg) => t.id))
    // The next new one is next in line: the retries took nothing.
    expect((await c.post('/tasks', { channel: 'tasks/lin', text: 'next' })).task.labels['board.number']).toBe(
      '4',
    )
    expect(
      (await c.post('/messages', { channel: 'notes', text: 'next' })).message.labels['board.number'],
    ).toBe('2')
  })

  it('numbers a scheduled root when it sends', async () => {
    const { c, name } = await setup()
    await c.post('/_ob/rules', { channel: 'notes', root: { number: true } })
    await c.post('/messages', { channel: 'notes', text: 'first' })
    const { schedule } = await c.post('/schedules', { channel: 'notes', text: 'later', in: '1h' })
    const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
    await runInDurableObject(stub, async (instance: BoardDO, state) => {
      const id = Number(String(schedule.id).slice(1))
      state.storage.sql.exec('UPDATE schedules SET next_at = ? WHERE id = ?', Date.now() - 1, id)
      await instance.alarm()
    })
    const { messages } = await c.get('/messages?channel=notes')
    expect(messages.map((m: Msg) => [m.text, m.labels['board.number']])).toEqual([
      ['first', '1'],
      ['later', '2'],
    ])
  })
})

describe('migrating', () => {
  it('takes a v4 board, with its data, to v5 and on, then sets rules and numbers on it', async () => {
    const { c, name } = await setup()
    await c.post('/_ob/schemas', { name: 'note', version: 1, schema: note })
    const old = (await c.post('/tasks', { channel: 'tasks/lin', text: block('kept') })).task
    await c.post('/messages', { re: old.id, text: 'a reply' })
    await c.post('/watchers', { watch: { w: { tail: 'tasks/' } } })
    const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      const db = state.storage.sql
      // A v4 board: no rules, no channel_numbers.
      for (const t of ['rules', 'channel_numbers']) db.exec(`DROP TABLE ${t}`)
      db.exec('ALTER TABLE schedules DROP COLUMN creator_token')
      db.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'")
      const before = db.exec('SELECT count(*) AS n FROM events').one().n
      migrate(db)
      expect(db.exec("SELECT value FROM meta WHERE key = 'schema_version'").one().value).toBe(
        String(SCHEMA_VERSION),
      )
      expect(db.exec('SELECT count(*) AS n FROM events').one().n).toBe(before)
      expect(db.exec('SELECT count(*) AS n FROM rules').one().n).toBe(0)
      expect(db.exec('SELECT count(*) AS n FROM channel_numbers').one().n).toBe(0)
    })
    // What was there reads as before.
    const thread = await c.get(`/messages/${old.id}`)
    expect(thread.message).toMatchObject({ text: block('kept'), labels: { 'board.task': 'ready' } })
    expect(thread.replies.map((r: Msg) => r.text)).toEqual(['a reply'])
    expect((await c.get('/schemas/note@1')).schema.id).toBe('note@1')
    expect((await c.get('/watchers')).watchers.map((r: { watch: object }) => Object.keys(r.watch))).toEqual([
      ['w'],
    ])
    // And the new tables work.
    await c.post('/_ob/rules', {
      channel: 'tasks/',
      root: { task: 'task', blocks: ['note@1'], number: true },
    })
    const next = await c.post('/tasks', { channel: 'tasks/lin', text: block('new') })
    expect(next.task.labels['board.number']).toBe('1')
    expect(await refusal(await c.call('POST', '/messages', { channel: 'tasks/lin', text: 'x' }))).toEqual([
      400,
      'rule_failed',
    ])
  })
})
