// A request for a board nobody created writes nothing: no schema, no name, whoever sends it.
import { env, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { BoardDO } from '../../src/board/do'
import { admin, client, fetchWorker, ORIGIN, person, refusal, unique } from './helpers'

/** The tables in a board DO's SQLite, without booting it into a board. */
async function tables(name: string): Promise<number> {
  const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
  return runInDurableObject(stub, async (_instance, state) => {
    return state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM sqlite_master').one().n
  })
}

const del = (name: string) =>
  fetchWorker(`${ORIGIN}/api/admin/boards/${name}?confirm=${name}`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer test-admin' },
  })

describe('boards nobody created', () => {
  it('answer 404 board_not_found to anyone and keep no storage', async () => {
    const name = unique('ghost').toLowerCase()
    const mount = `${ORIGIN}/api/boards/${name}`
    expect(await refusal(await fetchWorker(`${mount}/me`))).toEqual([404, 'board_not_found'])
    expect(
      await refusal(await fetchWorker(`${mount}/me`, { headers: { authorization: 'Bearer ob_nope' } })),
    ).toEqual([404, 'board_not_found'])
    const ada = client((await person()).token, mount)
    expect(await refusal(await ada.call('POST', '/messages', { channel: 'x', text: 'hi' }))).toEqual([
      404,
      'board_not_found',
    ])
    expect(await refusal(await ada.call('GET', '/events?wait=1'))).toEqual([404, 'board_not_found'])
    expect(
      await refusal(await ada.call('GET', '/events', undefined, { accept: 'text/event-stream' })),
    ).toEqual([404, 'board_not_found'])
    expect(await refusal(await ada.call('POST', '/tasks/claim', { wait: 1 }))).toEqual([
      404,
      'board_not_found',
    ])
    expect(await tables(name)).toBe(0)
  })

  it('stay empty when the Directory forgets a token or a principal on them', async () => {
    const name = unique('ghost').toLowerCase()
    const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
    await stub.forget('0'.repeat(64))
    await stub.forgetPrincipal('ob:user:nobody', true)
    expect(await tables(name)).toBe(0)
  })

  it('a name no board can have is a JSON 404 from the Worker, not a 500', async () => {
    const ada = (await person()).token
    for (const raw of ['%E2%98%83', 'a%00b', 'has%20space', `${'a'.repeat(65)}`, '-lead', 'a.b']) {
      const res = await fetchWorker(`${ORIGIN}/api/boards/${raw}/me`, {
        headers: { authorization: `Bearer ${ada}` },
      })
      expect(res.status, raw).toBe(404)
      expect(res.headers.get('content-type'), raw).toContain('application/json')
      const mcp = await fetchWorker(`${ORIGIN}/mcp/${raw}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ada}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      expect(mcp.status, raw).toBe(404)
      expect(mcp.headers.get('content-type'), raw).toContain('application/json')
    }
  })

  it('a board name in any case still reaches the board', async () => {
    const name = unique('cased').toLowerCase()
    expect((await admin('/boards', { name })).status).toBe(201)
    const ada = client((await person()).token, `${ORIGIN}/api/boards/${name.toUpperCase()}`)
    expect((await ada.call('GET', '/me')).status).toBe(200)
  })

  it('a created board gets its schema; a deleted one goes back to empty, and can be created again', async () => {
    const name = unique('cycle').toLowerCase()
    expect((await admin('/boards', { name })).status).toBe(201)
    expect(await tables(name)).toBeGreaterThan(0)
    const ada = client((await person()).token, `${ORIGIN}/api/boards/${name}`)
    await ada.post('/messages', { channel: 'notes', text: 'before' })
    expect((await del(name)).status).toBe(200)
    expect(await refusal(await ada.call('GET', '/me'))).toEqual([404, 'board_not_found'])
    expect(await tables(name)).toBe(0)
    expect((await admin('/boards', { name })).status).toBe(201)
    const { messages } = await ada.get('/messages?channel=notes')
    expect(messages).toEqual([])
  })

  it('a failed wipe leaves the board serving, so the Directory can retry the delete', async () => {
    const name = unique('failwipe').toLowerCase()
    expect((await admin('/boards', { name })).status).toBe(201)
    const ada = client((await person()).token, `${ORIGIN}/api/boards/${name}`)
    await ada.post('/messages', { channel: 'notes', text: 'kept' })
    const stub = env.BOARD.get(env.BOARD.idFromName(`board:${name}`))
    const failed = await runInDurableObject(stub, async (instance: BoardDO, state) => {
      const deleteAll = state.storage.deleteAll.bind(state.storage)
      const storage = state.storage as unknown as { deleteAll: () => Promise<void> }
      storage.deleteAll = async () => {
        throw new Error('wipe failed')
      }
      try {
        await instance.destroy()
        return 'no error'
      } catch (error) {
        return String(error)
      } finally {
        storage.deleteAll = deleteAll
      }
    })
    expect(failed).toContain('wipe failed')
    const { messages } = await ada.get('/messages?channel=notes')
    expect(messages.map((m: { text: string }) => m.text)).toEqual(['kept'])
    expect((await del(name)).status).toBe(200)
    expect(await tables(name)).toBe(0)
  })

  it('general works on a fresh deployment without being created', async () => {
    const ada = client((await person()).token)
    expect((await ada.call('GET', '/me')).status).toBe(200)
  })
})
