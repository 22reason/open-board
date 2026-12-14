import { runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type { BoardDO } from '../../src/board/do'
import { type FileBody, type FileStore, parseRange, R2Store, SqlStore } from '../../src/storage/store'
import { unique } from '../board/helpers'

const FILES = (env as unknown as { FILES: R2Bucket }).FILES
const MiB = 1024 * 1024

const bytes = async (body: FileBody | null) => new Uint8Array(await new Response(body).arrayBuffer())

/** The same checks for both stores: whole, ranged across a chunk edge, head, delete. */
async function exercise(store: FileStore, key: string): Promise<void> {
  const data = new Uint8Array(2.5 * MiB).map((_, i) => i % 251)
  expect(await store.head(key)).toBeNull()
  expect(await store.get(key)).toBeNull()
  expect(await store.put(key, data, { type: 'application/octet-stream' })).toEqual({ size: data.byteLength })
  expect(await store.head(key)).toEqual({ size: data.byteLength })
  expect(await bytes(await store.get(key))).toEqual(data)
  const across = { offset: MiB - 10, length: 20 }
  expect(await bytes(await store.get(key, across))).toEqual(data.slice(MiB - 10, MiB + 10))
  const tail = { offset: 2 * MiB + 5, length: MiB / 2 - 5 }
  expect(await bytes(await store.get(key, tail))).toEqual(data.slice(2 * MiB + 5))
  await store.delete([key])
  expect(await store.head(key)).toBeNull()
  expect(await store.get(key)).toBeNull()
}

describe('file stores', () => {
  it('SqlStore keeps chunks in the board and reads only the range', async () => {
    // general writes its schema on its first request, as on a fresh deployment.
    await exports.default.fetch('https://b.example/api/board/me')
    const stub = env.BOARD.get(env.BOARD.idFromName('board:general'))
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      await exercise(new SqlStore(state.storage.sql), unique('sql'))
    })
  })

  it('R2Store keeps objects in the FILES bucket', async () => {
    await exercise(new R2Store(FILES), `test/${unique('r2')}`)
  })

  it('R2Store refuses to replace an object when asked', async () => {
    const store = new R2Store(FILES)
    const key = `test/${unique('once')}`
    expect(await store.put(key, new Uint8Array([1]), { type: 'text/plain', ifAbsent: true })).toEqual({
      size: 1,
    })
    expect(await store.put(key, new Uint8Array([1, 2]), { type: 'text/plain', ifAbsent: true })).toBeNull()
    expect(await store.head(key)).toEqual({ size: 1 })
  })
})

describe('Range', () => {
  it('reads one bytes range, and serves the whole file for anything else', () => {
    expect(parseRange(null, 10)).toBeNull()
    expect(parseRange('bytes=0-4', 10)).toEqual({ offset: 0, length: 5 })
    expect(parseRange('bytes=5-', 10)).toEqual({ offset: 5, length: 5 })
    expect(parseRange('bytes=-3', 10)).toEqual({ offset: 7, length: 3 })
    expect(parseRange('bytes=-30', 10)).toEqual({ offset: 0, length: 10 })
    expect(parseRange('bytes=8-99', 10)).toEqual({ offset: 8, length: 2 })
    expect(parseRange('bytes=10-', 10)).toBe('unsatisfiable')
    expect(parseRange('bytes=-0', 10)).toBe('unsatisfiable')
    expect(parseRange('bytes=5-2', 10)).toBeNull()
    expect(parseRange('bytes=0-1,4-5', 10)).toBeNull()
    expect(parseRange('items=0-1', 10)).toBeNull()
  })
})
