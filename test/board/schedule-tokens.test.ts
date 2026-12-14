// A schedule ends with the token that made it: revoked, expired, or gone, nothing posts as it later.
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { type BoardDO, migrate, SCHEMA_VERSION } from '../../src/board/do'
import { admin, client, ORIGIN, person, unique } from './helpers'

const board = () => env.BOARD.get(env.BOARD.idFromName('board:general'))
const directory = () => env.DIRECTORY.get(env.DIRECTORY.idFromName('directory'))

/** Make the schedules due now and run the alarm. */
async function due(...ids: string[]): Promise<void> {
  await runInDurableObject(board(), async (_do: BoardDO, state) => {
    for (const id of ids) {
      state.storage.sql.exec(
        'UPDATE schedules SET next_at = ? WHERE id = ?',
        Date.now() - 1000,
        Number(id.slice(1)),
      )
    }
  })
  expect(await runDurableObjectAlarm(board())).toBe(true)
}

/** A second token for the same principal. */
async function mint(principal: string): Promise<{ token: string; id: string }> {
  const res = await admin('/tokens', { principal })
  expect(res.status).toBe(201)
  return res.json()
}

describe('schedules and the token that made them', () => {
  it('revoking the token ends its pending schedules at once; another token of the same principal keeps its own', async () => {
    const p = await person()
    const second = await mint(p.principal.id)
    const channel = unique('revsched')
    const a = client(p.token)
    const b = client(second.token)
    const { schedule: gone } = await a.post('/schedules', { channel, text: 'from a', every: '1h' })
    const { schedule: kept } = await b.post('/schedules', { channel, text: 'from b', every: '1h' })

    expect((await admin(`/tokens/${p.tokenId}/revoke`, {})).status).toBe(200)
    const all = (await b.get(`/schedules?channel=${channel}&all=true`)).schedules as {
      id: string
      state: string
      canceled: { reason: string } | null
    }[]
    expect(all.find((s) => s.id === gone.id)).toMatchObject({
      state: 'canceled',
      canceled: { reason: 'revoked' },
    })
    expect(all.find((s) => s.id === kept.id)).toMatchObject({ state: 'pending', canceled: null })

    await due(kept.id)
    const { messages } = await b.get(`/messages?channel=${channel}`)
    expect(messages.map((m: { text: string }) => m.text)).toEqual(['from b'])
  })

  it('a token that stopped resolving by send time ends the schedule instead of posting', async () => {
    const p = await person()
    const channel = unique('expsched')
    const c = client(p.token)
    const { schedule } = await c.post('/schedules', { channel, text: 'late', every: '1h' })
    // Expire the token in the Directory alone, as if its fan-out to this board never arrived.
    await runInDurableObject(directory(), async (_do, state) => {
      state.storage.sql.exec('UPDATE tokens SET expires_at = ? WHERE id = ?', Date.now() - 1000, p.tokenId)
    })
    await due(schedule.id)

    const other = client((await mint(p.principal.id)).token)
    const { messages } = await other.get(`/messages?channel=${channel}`)
    expect(messages).toEqual([])
    const [row] = (await other.get(`/schedules?channel=${channel}&all=true`)).schedules
    expect(row).toMatchObject({
      id: schedule.id,
      sent: 0,
      state: 'canceled',
      canceled: { reason: 'revoked' },
    })
  })

  it('a schedule with no token on record (made before v6, or by an Access session) sends as its principal', async () => {
    const p = await person()
    const channel = unique('oldsched')
    const c = client(p.token)
    const { schedule } = await c.post('/schedules', { channel, text: 'still here', every: '1h' })
    await runInDurableObject(board(), async (_do: BoardDO, state) => {
      state.storage.sql.exec(
        'UPDATE schedules SET creator_token = NULL WHERE id = ?',
        Number(schedule.id.slice(1)),
      )
    })
    await due(schedule.id)
    const { messages } = await c.get(`/messages?channel=${channel}`)
    expect(messages.map((m: { text: string }) => m.text)).toEqual(['still here'])
  })

  it('stores the hash of the token, never the token', async () => {
    const p = await person()
    const { schedule } = await client(p.token).post('/schedules', {
      channel: unique('hash'),
      text: 't',
      in: '1h',
    })
    const stored = await runInDurableObject(board(), async (_do: BoardDO, state) => {
      return state.storage.sql
        .exec<{ t: string | null }>(
          'SELECT creator_token AS t FROM schedules WHERE id = ?',
          Number(schedule.id.slice(1)),
        )
        .one().t
    })
    expect(stored).toMatch(/^[0-9a-f]{64}$/)
    expect(stored).not.toContain(p.token)
  })

  it('migrates a v5 board: a schedule it already had keeps sending, a new one records its token', async () => {
    const name = unique('v5').toLowerCase()
    expect((await admin('/boards', { name })).status).toBe(201)
    const p = await person()
    const c = client(p.token, `${ORIGIN}/api/boards/${name}`)
    const { schedule: old } = await c.post('/schedules', { channel: 'general', text: 'from v5', every: '1h' })
    const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      const db = state.storage.sql
      db.exec('ALTER TABLE schedules DROP COLUMN creator_token')
      db.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'")
      migrate(db)
      expect(db.exec("SELECT value FROM meta WHERE key = 'schema_version'").one().value).toBe(
        String(SCHEMA_VERSION),
      )
      expect(db.exec('SELECT creator_token AS t FROM schedules').one().t).toBeNull()
      db.exec('UPDATE schedules SET next_at = ?', Date.now() - 1000)
    })
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const { messages } = await c.get('/messages?channel=general')
    expect(messages.map((m: { text: string }) => m.text)).toEqual(['from v5'])
    const { schedule } = await c.post('/schedules', { channel: 'general', text: 'from v6', in: '1h' })
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      const row = state.storage.sql
        .exec<{ t: string | null }>(
          'SELECT creator_token AS t FROM schedules WHERE id = ?',
          Number(schedule.id.slice(1)),
        )
        .one()
      expect(row.t).toMatch(/^[0-9a-f]{64}$/)
    })
    const all = (await c.get('/schedules?channel=general&all=true')).schedules as { id: string }[]
    expect(all.find((x) => x.id === old.id)).toMatchObject({ sent: 1, state: 'pending' })
  })
})
