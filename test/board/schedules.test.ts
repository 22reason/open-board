import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { type BoardDO, migrate, SCHEMA_VERSION } from '../../src/board/do'
import { admin, client, ORIGIN, person, refusal, unique } from './helpers'

const board = () => env.BOARD.get(env.BOARD.idFromName('board:general'))

/** Make the schedule due now and run the alarm. */
async function due(id: string): Promise<void> {
  await runInDurableObject(board(), async (_do: BoardDO, state) => {
    state.storage.sql.exec(
      'UPDATE schedules SET next_at = ? WHERE id = ?',
      Date.now() - 1000,
      Number(id.slice(1)),
    )
  })
  expect(await runDurableObjectAlarm(board())).toBe(true)
}

describe('schedules', () => {
  it('sends a reply as its creator on the alarm, once per send', async () => {
    const p = await person()
    const c = client(p.token)
    const { message } = await c.post('/messages', { channel: unique('sched'), text: 'root' })
    const { schedule } = await c.post('/schedules', { re: message.id, text: 'ping', every: '1h', times: 2 })
    expect(schedule).toMatchObject({ re: message.id, text: 'ping', state: 'pending', sent: 0, times: 2 })
    expect((await c.get(`/messages/${message.id}`)).schedules.map((s: { id: string }) => s.id)).toEqual([
      schedule.id,
    ])

    await due(schedule.id)
    const thread = await c.get(`/messages/${message.id}`)
    expect(thread.replies).toHaveLength(1)
    expect(thread.replies[0]).toMatchObject({ text: 'ping', by: { principal: p.principal.id } })
    // The alarm running again before the next slot sends nothing.
    await runDurableObjectAlarm(board())
    expect((await c.get(`/messages/${message.id}`)).replies).toHaveLength(1)

    await due(schedule.id)
    const after = await c.get(`/schedules?re=${message.id}&all=true`)
    expect(after.schedules[0]).toMatchObject({ sent: 2, state: 'done', next: null })
    expect((await c.get(`/messages/${message.id}`)).replies).toHaveLength(2)
  })

  it('lists pending schedules and cancels by its creator only', async () => {
    const c = client((await person()).token)
    const channel = unique('sched')
    const other = client((await person()).token, undefined, { 'x-board-can': `${channel}=read,post` })
    const { schedule } = await c.post('/schedules', { channel, text: 'later', in: '1h' })
    expect(schedule.id).toMatch(/^s\d+$/)
    expect((await c.get(`/schedules?channel=${channel}`)).schedules).toHaveLength(1)
    expect((await refusal(await other.call('POST', `/schedules/${schedule.id}/cancel`, {})))[0]).toBe(403)
    const out = await c.post(`/schedules/${schedule.id}/cancel`, {})
    expect(out.schedule.state).toBe('canceled')
    expect((await c.get(`/schedules?channel=${channel}`)).schedules).toEqual([])
    expect((await c.get(`/schedules?channel=${channel}&all=true`)).schedules).toHaveLength(1)
    expect((await refusal(await c.call('POST', '/schedules/s999999/cancel', {})))[0]).toBe(404)
  })

  it('refuses timing that contradicts itself or reaches past a year', async () => {
    const c = client((await person()).token)
    const bodies = [
      { channel: 'x', text: 't' },
      { channel: 'x', text: 't', in: '1m', at: '2030-01-01T00:00:00Z' },
      { channel: 'x', text: 't', in: '400d' },
      { channel: 'x', text: 't', in: '1m', times: 2 },
      { text: 't', in: '1m' },
    ]
    for (const body of bodies) {
      expect(await refusal(await c.call('POST', '/schedules', body)), JSON.stringify(body)).toEqual([
        400,
        'invalid_request',
      ])
    }
  })

  it('migrates a board made with the v1 schedules table, then schedules on it', async () => {
    const name = unique('old').toLowerCase()
    expect((await admin('/boards', { name })).status).toBe(201)
    const c = client((await person()).token, `${ORIGIN}/api/boards/${name}`)
    await c.post('/messages', { channel: 'general', text: 'wake the board' })
    const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      const sql = state.storage.sql
      sql.exec('DROP TABLE schedules')
      sql.exec(V1_SCHEDULES)
      // And the attachments table as v1 had it, before R2.
      sql.exec('ALTER TABLE attachments DROP COLUMN r2_key')
      sql.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'")
      migrate(sql)
    })
    const { schedule } = await c.post('/schedules', { channel: 'general', text: 'later', in: '1h' })
    expect(schedule).toMatchObject({ text: 'later', state: 'pending' })
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      const version = state.storage.sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").one()
      expect(version.value).toBe(String(SCHEMA_VERSION))
    })
  })
})

/** The schedules table as v1 (main before tasks) made it. */
const V1_SCHEDULES = `CREATE TABLE schedules (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  creator_actor   TEXT    NOT NULL,
  creator_principal TEXT  NOT NULL,
  creator_profile TEXT,
  creator_scope   TEXT,
  blind           INTEGER NOT NULL DEFAULT 0,
  channel         TEXT,
  re              INTEGER,
  text            TEXT    NOT NULL,
  labels          TEXT    NOT NULL DEFAULT '{}',
  attachments     TEXT    NOT NULL DEFAULT '[]',
  no_sync         INTEGER NOT NULL DEFAULT 0,
  first_at        INTEGER NOT NULL,
  every_ms        INTEGER,
  until_at        INTEGER,
  times           INTEGER,
  n               INTEGER NOT NULL DEFAULT 0,
  next_at         INTEGER,
  canceled        TEXT,
  created_at      INTEGER NOT NULL
)`
