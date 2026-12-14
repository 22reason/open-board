import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { type BoardDO, migrate, SCHEMA_VERSION } from '../../src/board/do'
import { admin, type Client, client, ORIGIN, person, refusal, socket, unique } from './helpers'

const board = () => env.BOARD.get(env.BOARD.idFromName('board:general'))

interface Match {
  id: string
  watcher: string
  thread: string
  lease: string
  attempt: number
  event: { type: string; cursor: string; message?: { id: string; text: string } }
}

const register = (c: Client, watch: Record<string, string>) =>
  c.post('/watchers', {
    watch: Object.fromEntries(Object.entries(watch).map(([id, tail]) => [id, { tail }])),
  })

const pull = async (c: Client, query = ''): Promise<Match[]> =>
  (await c.get(`/watchers/matches${query ? `?${query}` : ''}`)).matches

const ack = (c: Client, m: Match, extra: Record<string, unknown> = {}) =>
  c.call('POST', `/watchers/matches/${m.id}/ack`, { lease: m.lease, ...extra })

/** Runs SQL in the general board's DO: moves a match's clock without waiting. */
const sql = (query: string, ...params: (string | number)[]) =>
  runInDurableObject(board(), async (_do: BoardDO, state) => {
    state.storage.sql.exec(query, ...params)
  })

const rows = <T>(query: string, ...params: (string | number)[]) =>
  runInDurableObject(board(), async (_do: BoardDO, state) =>
    state.storage.sql.exec(query, ...params).toArray(),
  ) as Promise<T[]>

describe('registering', () => {
  it('replaces the caller registration and lists it, every one for manage everywhere', async () => {
    const ada = await person()
    const c = client(ada.token)
    const ch = unique('reg')
    const view = await register(c, { triage: ch, done: `${ch} --label state=done` })
    expect(view).toMatchObject({
      owner: ada.principal.id,
      url: null,
      sync: [],
      watch: { triage: { tail: ch }, done: { tail: `${ch} --label state=done` } },
    })
    expect(view.hash).toMatch(/^[0-9a-f]{32}$/)
    // The hash is the set's, not the order it came in.
    const again = await register(c, { done: `${ch} --label state=done`, triage: ch })
    expect(again.hash).toBe(view.hash)

    const replaced = await register(c, { triage: ch })
    expect(Object.keys(replaced.watch)).toEqual(['triage'])
    const listed = (await c.get('/watchers')).watchers.filter(
      (r: { owner: string }) => r.owner === ada.principal.id,
    )
    expect(listed).toEqual([replaced])

    // A token without manage everywhere sees its own registration only.
    const bob = await person(unique('bob'), { can: { [`${ch}/`]: ['read', 'post'] } })
    const b = client(bob.token)
    expect((await b.get('/watchers')).watchers).toEqual([])
    await register(b, { mine: `${ch}/` })
    expect((await b.get('/watchers')).watchers.map((r: { owner: string }) => r.owner)).toEqual([
      bob.principal.id,
    ])
    // Ada, with manage everywhere, sees both.
    const owners = (await c.get('/watchers')).watchers.map((r: { owner: string }) => r.owner)
    expect(owners).toEqual(expect.arrayContaining([ada.principal.id, bob.principal.id]))
  })

  it('refuses a tail vb tail would refuse, a bad ID, too many watchers, a sync, and waking', async () => {
    const c = client((await person()).token)
    const bad = async (watch: Record<string, string>) => {
      const res = await c.call('POST', '/watchers', {
        watch: Object.fromEntries(Object.entries(watch).map(([id, tail]) => [id, { tail }])),
      })
      const body = (await res.json()) as { error: { code: string; message: string } }
      return [res.status, body.error.code, body.error.message] as const
    }
    expect(await bad({ w: 'dev --after 12' })).toEqual([
      400,
      'bad_watcher',
      "watch w: --after isn't a filter",
    ])
    expect((await bad({ w: 'dev --mentions' }))[2]).toContain('a watcher has no "me"')
    expect((await bad({ w: '--mentions me' }))[1]).toBe('bad_watcher')
    expect((await bad({ w: 'dev ops' }))[2]).toContain('expected one channel')
    expect((await bad({ w: 'Not A Channel' }))[1]).toBe('bad_watcher')
    expect((await bad({ w: '--label "Bad Key"' }))[1]).toBe('bad_watcher')
    expect((await bad({ '9lives': 'dev' }))[1]).toBe('bad_watcher')
    expect((await bad({ has_underscore: 'dev' }))[1]).toBe('bad_watcher')
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`w${i}`, 'dev']))
    expect((await bad(many)).slice(0, 2)).toEqual([400, 'too_many_watchers'])
    expect(
      await refusal(
        await c.call('POST', '/watchers', { watch: {}, sync: [{ key: 'slack', platform: 'slack' }] }),
      ),
    ).toEqual([403, 'forbidden'])
    expect(await refusal(await c.call('POST', '/watchers', { watch: {}, url: 'https://x.example' }))).toEqual(
      [501, 'no_wake_by_url'],
    )
    expect(await refusal(await c.call('POST', '/watchers', { watch: {}, path: '/api/board' }))).toEqual([
      501,
      'no_wake_by_path',
    ])
    // A tail that parses: every filter, quoted.
    await register(c, {
      all: `dev/ --re 12 --by @ada --mentions @grace --source board --label state=open --label "pr" --text "build failed" --all`,
    })
  })

  it('holds at most 256 watchers on a board', async () => {
    const name = unique('wb')
    expect((await admin('/boards', { name })).status).toBe(201)
    const mount = `${ORIGIN}/api/boards/${name}`
    const watch = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`w${i}`, { tail: 'dev' }]))
    for (let i = 0; i < 4; i++) {
      const c = client((await person()).token, mount)
      await c.post('/watchers', { watch: watch(64) })
    }
    const fifth = client((await person()).token, mount)
    expect(await refusal(await fifth.call('POST', '/watchers', { watch: watch(1) }))).toEqual([
      400,
      'too_many_watchers',
    ])
  })

  it('refuses a caller narrowed with x-board-can: registering, pulling, and acking', async () => {
    const p = await person()
    await register(client(p.token), { w: 'dev' })
    const narrowed = client(p.token, undefined, { 'x-board-can': 'dev=all' })
    expect(await refusal(await narrowed.call('POST', '/watchers', { watch: {} }))).toEqual([403, 'forbidden'])
    expect(await refusal(await narrowed.call('GET', '/watchers/matches'))).toEqual([403, 'forbidden'])
    expect(await refusal(await narrowed.call('GET', '/watchers/matches?wait=1'))).toEqual([403, 'forbidden'])
    expect(await refusal(await narrowed.call('POST', '/watchers/matches/m1/ack', { lease: 'x' }))).toEqual([
      403,
      'forbidden',
    ])
  })
})

describe('migrating', () => {
  it('takes a v3 board, with R2 attachment keys and no watcher tables, to v4 and on', async () => {
    const name = unique('v3').toLowerCase()
    expect((await admin('/boards', { name })).status).toBe(201)
    const c = client((await person()).token, `${ORIGIN}/api/boards/${name}`)
    await c.post('/messages', { channel: 'general', text: 'wake the board' })
    const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      const db = state.storage.sql
      for (const t of ['watcher_registrations', 'watcher_matches', 'watcher_failures'])
        db.exec(`DROP TABLE ${t}`)
      db.exec('ALTER TABLE schedules DROP COLUMN creator_token')
      db.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'")
      migrate(db)
      // v4 made the watcher tables; later steps run too, up to the newest.
      expect(db.exec("SELECT value FROM meta WHERE key = 'schema_version'").one().value).toBe(
        String(SCHEMA_VERSION),
      )
      // R2's v3 column stays as it was.
      const columns = db
        .exec('PRAGMA table_info(attachments)')
        .toArray()
        .map((r) => r.name)
      expect(columns).toContain('r2_key')
      expect(
        db
          .exec('PRAGMA table_info(watcher_matches)')
          .toArray()
          .map((r) => r.name),
      ).toContain('head')
    })
    await register(c, { w: 'general' })
    await c.post('/messages', { channel: 'general', text: 'after' })
    expect((await pull(c)).map((m) => m.event.message!.text)).toEqual(['after'])
  })
})

describe('matching', () => {
  it('hands out a post to a pull, takes its ack, and refuses a second ack', async () => {
    const p = await person()
    const c = client(p.token)
    const ch = unique('m')
    expect(await refusal(await c.call('GET', '/watchers/matches'))).toEqual([404, 'no_registration'])
    await register(c, { triage: ch })
    const { message } = await c.post('/messages', { channel: ch, text: 'help' })
    await c.post('/messages', { channel: unique('other'), text: 'elsewhere' })
    const [m, ...rest] = await pull(c)
    expect(rest).toEqual([])
    expect(m).toMatchObject({ watcher: 'triage', thread: message.id, attempt: 0 })
    expect(m!.event).toMatchObject({ type: 'message.posted', message: { id: message.id, text: 'help' } })
    expect(m!.lease).toMatch(/^[0-9a-f]{32}$/)
    expect((await ack(c, m!)).status).toBe(200)
    expect(await refusal(await ack(c, m!))).toEqual([404, 'no_match'])
    expect(await pull(c)).toEqual([])
    expect(await refusal(await c.call('POST', '/watchers/matches/nope/ack', { lease: 'x' }))).toEqual([
      404,
      'no_match',
    ])
  })

  it('delivers an event when its message matches before or after it, labels on the root included', async () => {
    const p = await person()
    const c = client(p.token)
    const ch = unique('ba')
    await register(c, { open: `${ch} --label state=open` })
    const { message: root } = await c.post('/messages', { channel: ch, text: 'root' })
    expect(await pull(c)).toEqual([])

    // Enters the view: the label change matches after it.
    await c.post(`/messages/${root.id}/labels`, { set: { state: 'open' } })
    // A reply in a labeled thread matches through its root.
    const { message: reply } = await c.post('/messages', { re: root.id, text: 'a reply' })
    const types: string[] = []
    for (let i = 0; i < 2; i++) {
      const [m] = await pull(c)
      types.push(`${m!.event.type}:${m!.event.message!.id}`)
      await ack(c, m!)
    }
    expect(types).toEqual([`labels.changed:${root.id}`, `message.posted:${reply.id}`])

    // Leaves the view: the unset matches before it. After that, nothing does.
    await c.post(`/messages/${root.id}/labels`, { unset: ['state'] })
    const [left] = await pull(c)
    expect(left!.event.type).toBe('labels.changed')
    await ack(c, left!)
    await c.post('/messages', { re: root.id, text: 'after it left' })
    expect(await pull(c)).toEqual([])
  })

  it("never wakes a watcher on its own writes, but does on a schedule's sends", async () => {
    const p = await person()
    const c = client(p.token)
    const asBot = client(p.token, undefined, { 'x-board-profile': 'bot' })
    const asOther = client(p.token, undefined, { 'x-board-profile': 'other' })
    const ch = unique('own')
    await register(c, { bot: ch })
    await asBot.post('/messages', { channel: ch, text: 'mine' })
    expect(await pull(c)).toEqual([])
    const { message } = await asOther.post('/messages', { channel: ch, text: 'not mine' })
    const [m] = await pull(c)
    expect(m!.event.message!.id).toBe(message.id)
    await ack(c, m!)

    // What it schedules wakes it when it sends.
    const { schedule } = await asBot.post('/schedules', {
      channel: ch,
      text: 'check CI',
      at: new Date(Date.now() + 3_600_000).toISOString(),
    })
    await sql(
      'UPDATE schedules SET next_at = ? WHERE id = ?',
      Date.now() - 1000,
      Number(schedule.id.slice(1)),
    )
    expect(await runDurableObjectAlarm(board())).toBe(true)
    const [sent] = await pull(c)
    expect(sent).toMatchObject({
      watcher: 'bot',
      event: { type: 'message.posted', message: { text: 'check CI' } },
    })
  })

  it('sees only what its owner may read', async () => {
    const base = unique('acl')
    const p = await person(unique('r'), { can: { [`${base}/a`]: ['read', 'post'] } })
    const writer = client((await person()).token)
    const c = client(p.token)
    await register(c, { any: '--text needle' })
    await writer.post('/messages', { channel: `${base}/b`, text: 'needle in b' })
    const { message } = await writer.post('/messages', { channel: `${base}/a`, text: 'needle in a' })
    const matches = await pull(c)
    expect(matches.map((m) => m.event.message!.id)).toEqual([message.id])
  })

  it('drops the matches of a watcher no longer registered', async () => {
    const c = client((await person()).token)
    const ch = unique('drop')
    await register(c, { a: ch, b: ch })
    await c.post('/messages', { channel: ch, text: 'x' })
    await register(c, { b: ch })
    expect((await pull(c)).map((m) => m.watcher)).toEqual(['b'])
  })
})

describe('pulling', () => {
  it('runs one thread at a time and in order, and threads side by side', async () => {
    const c = client((await person()).token)
    const ch = unique('order')
    await register(c, { w: ch })
    const { message: one } = await c.post('/messages', { channel: ch, text: 'one' })
    const { message: reply } = await c.post('/messages', { re: one.id, text: 'one, reply' })
    const { message: two } = await c.post('/messages', { channel: ch, text: 'two' })

    const first = await pull(c)
    expect(first.map((m) => m.event.message!.id)).toEqual([one.id, two.id])
    // The reply waits for its thread's first match, which a lease holds.
    expect(await pull(c)).toEqual([])
    await ack(c, first[0]!)
    const next = await pull(c)
    expect(next.map((m) => m.event.message!.id)).toEqual([reply.id])
    expect((await pull(c, 'limit=1')).length).toBe(0)
  })

  it('tries an error again after a wait, and gives up as watch.failed after 5 tries', async () => {
    const c = client((await person()).token)
    const ch = unique('retry')
    await register(c, { w: ch })
    const { message: root } = await c.post('/messages', { channel: ch, text: 'flaky' })
    const { message: reply } = await c.post('/messages', { re: root.id, text: 'behind it' })
    let m = (await pull(c))[0]!
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(m.attempt).toBe(attempt)
      expect((await ack(c, m, { error: `boom ${attempt}` })).status).toBe(200)
      if (attempt === 4) break
      // Waiting: 1 s, then 2, 4, 8.
      const [waiting] = await rows<{ retry_at: number }>(
        'SELECT retry_at FROM watcher_matches WHERE id = ?',
        Number(m.id.slice(1)),
      )
      const delay = waiting!.retry_at - Date.now()
      expect(delay).toBeGreaterThan(1000 * 2 ** attempt - 500)
      expect(delay).toBeLessThanOrEqual(1000 * 2 ** attempt)
      expect(await pull(c)).toEqual([])
      await sql('UPDATE watcher_matches SET retry_at = ? WHERE id = ?', Date.now() - 1, Number(m.id.slice(1)))
      m = (await pull(c))[0]!
    }
    const failed = await rows<{ watcher: string; error: string }>(
      'SELECT watcher, error FROM watcher_failures WHERE match_id = ?',
      Number(m.id.slice(1)),
    )
    expect(failed).toEqual([{ watcher: 'w', error: 'boom 4' }])
    // The thread goes on.
    const [after] = await pull(c)
    expect(after!.event.message!.id).toBe(reply.id)
  })

  it('hands a match whose lease ran out to the next pull, and refuses the old lease', async () => {
    const c = client((await person()).token)
    const ch = unique('lease')
    await register(c, { w: ch })
    await c.post('/messages', { channel: ch, text: 'slow' })
    const [m] = await pull(c)
    await sql(
      'UPDATE watcher_matches SET lease_until = ? WHERE id = ?',
      Date.now() - 1,
      Number(m!.id.slice(1)),
    )
    const [again] = await pull(c)
    expect(again).toMatchObject({ id: m!.id, attempt: 1 })
    expect(again!.lease).not.toBe(m!.lease)
    expect(await refusal(await ack(c, m!))).toEqual([409, 'stale_lease'])
    expect((await ack(c, again!)).status).toBe(200)
  })

  it('drops a match on skip', async () => {
    const c = client((await person()).token)
    const ch = unique('skip')
    await register(c, { w: ch })
    await c.post('/messages', { channel: ch, text: 'skip me' })
    const [m] = await pull(c)
    expect((await ack(c, m!, { skip: true })).status).toBe(200)
    await sql('UPDATE watcher_matches SET lease_until = 0 WHERE id = ?', Number(m!.id.slice(1)))
    expect(await pull(c)).toEqual([])
    expect(await refusal(await ack(c, m!))).toEqual([404, 'no_match'])
  })

  it('holds a pull with wait in the Worker until a write matches', async () => {
    const c = client((await person()).token)
    const ch = unique('wait')
    await register(c, { w: ch })
    const started = Date.now()
    const held = c.get('/watchers/matches?wait=10')
    await new Promise((r) => setTimeout(r, 300))
    const { message } = await c.post('/messages', { channel: ch, text: 'wake up' })
    const { matches } = await held
    expect(matches.map((m: Match) => m.event.message!.id)).toEqual([message.id])
    expect(Date.now() - started).toBeLessThan(5000)

    // With nothing coming, it answers none at the deadline.
    const t = Date.now()
    expect((await c.get('/watchers/matches?wait=1')).matches).toEqual([])
    expect(Date.now() - t).toBeGreaterThanOrEqual(900)
    expect(await refusal(await c.call('GET', '/watchers/matches?wait=26'))).toEqual([400, 'invalid_request'])
  })

  it('wakes a parked pull only when a match becomes a queue head', async () => {
    const p = await person()
    const c = client(p.token)
    const ch = unique('heads')
    await register(c, { w: ch })
    const { message: root } = await c.post('/messages', { channel: ch, text: 'root' })
    const [m] = await pull(c)
    const parked = await socket(p.token, 'mode=matches')
    await parked.until((f) => f.some((x) => x.startsWith('C')))
    // Behind a leased head: queued, and no one woken.
    await c.post('/messages', { re: root.id, text: 'behind' })
    await c.post('/messages', { channel: unique('elsewhere'), text: 'not matched' })
    await new Promise((r) => setTimeout(r, 200))
    expect(parked.frames.filter((x) => x.startsWith('R'))).toEqual([])
    // The ack makes the reply its queue's head.
    await ack(c, m!)
    await parked.until((f) => f.some((x) => x.startsWith('R')))
    // A free head answers a new park at once. Leased, a new thread's first match wakes it.
    const free = await socket(p.token, 'mode=matches')
    await free.until((f) => f.some((x) => x.startsWith('R')))
    await pull(c)
    const again = await socket(p.token, 'mode=matches')
    await again.until((f) => f.some((x) => x.startsWith('C')))
    await c.post('/messages', { channel: ch, text: 'a new thread' })
    await again.until((f) => f.some((x) => x.startsWith('R')))
  })

  it('pulls from 10,000 waiting matches by the heads index, oldest heads first', async () => {
    const p = await person()
    const c = client(p.token)
    const ch = unique('many')
    await register(c, { w: ch })
    const { message } = await c.post('/messages', { channel: ch, text: 'x' })
    await pull(c).then((ms) => Promise.all(ms.map((m) => ack(c, m))))
    const plan = await runInDurableObject(board(), async (_do: BoardDO, state) => {
      const db = state.storage.sql
      // 10 threads of 1000: one head each, 9990 rows behind them.
      db.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9999)
         INSERT INTO watcher_matches (owner, watcher, thread, seq, at, head)
         SELECT ?, 'w', 9000000 + i / 1000, ?, 0, CASE WHEN i % 1000 = 0 THEN 1 ELSE 0 END FROM n`,
        p.principal.id,
        Number(message.id),
      )
      return db
        .exec(
          `EXPLAIN QUERY PLAN SELECT * FROM watcher_matches WHERE owner = ?1 AND head = 1
           AND (lease_until IS NULL OR lease_until <= ?2) AND (retry_at IS NULL OR retry_at <= ?2)
           ORDER BY id LIMIT ?3`,
          p.principal.id,
          Date.now(),
          10,
        )
        .toArray()
        .map((r) => String(r.detail))
        .join('; ')
    })
    expect(plan).toContain('watcher_matches_heads')
    const first = await pull(c, 'limit=50')
    expect(first.map((m) => m.thread)).toEqual(Array.from({ length: 10 }, (_, i) => String(9_000_000 + i)))
    expect(await pull(c)).toEqual([])
    await Promise.all(first.map((m) => ack(c, m)))
    const second = await pull(c, 'limit=50')
    expect(second).toHaveLength(10)
    expect(second.every((m, i) => Number(m.id.slice(1)) === Number(first[i]!.id.slice(1)) + 1)).toBe(true)
  })

  it('wakes a held pull when an ack frees the next match in a thread', async () => {
    const c = client((await person()).token)
    const ch = unique('wake')
    await register(c, { w: ch })
    const { message: root } = await c.post('/messages', { channel: ch, text: 'root' })
    const { message: reply } = await c.post('/messages', { re: root.id, text: 'reply' })
    const [m] = await pull(c)
    const held = c.get('/watchers/matches?wait=10')
    await new Promise((r) => setTimeout(r, 300))
    await ack(c, m!)
    const { matches } = await held
    expect(matches.map((x: Match) => x.event.message!.id)).toEqual([reply.id])
  })
})
