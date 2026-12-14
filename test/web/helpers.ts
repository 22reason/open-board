import { ApiError, type Transport } from '../../web/src/api'
import { BoardStore, type Clock, type KV } from '../../web/src/store'
import type { Me, Msg } from '../../web/src/types'

export interface Call {
  method: 'GET' | 'POST'
  path: string
  body: unknown
  resolve(v: unknown): void
  reject(e: unknown): void
}

/** A transport whose every request waits until the test answers it. */
export function fakeApi() {
  const calls: Call[] = []
  const api: Transport = {
    get: <T>(path: string, query?: unknown) =>
      new Promise<T>((resolve, reject) =>
        calls.push({ method: 'GET', path, body: query, resolve: resolve as (v: unknown) => void, reject }),
      ),
    post: <T>(path: string, body?: unknown) =>
      new Promise<T>((resolve, reject) =>
        calls.push({ method: 'POST', path, body, resolve: resolve as (v: unknown) => void, reject }),
      ),
  }
  const take = (pred: (c: Call) => boolean = () => true): Call => {
    const i = calls.findIndex(pred)
    if (i < 0)
      throw new Error(`no matching call; pending: ${calls.map((c) => `${c.method} ${c.path}`).join(', ')}`)
    return calls.splice(i, 1)[0]!
  }
  return { api, calls, take }
}

export function fakeClock(start = Date.parse('2026-11-19T12:00:00.000Z')) {
  let now = start
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const clock: Clock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout(t) {
      timers.delete(t as number)
    },
  }
  const advance = (ms: number) => {
    now += ms
    for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at > now) continue
      timers.delete(id)
      t.fn()
    }
  }
  return { clock, advance, timers }
}

export function memoryKV(): KV & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  }
}

export const ADA: Me = {
  actor: 'ob:user:ada',
  principal: 'ob:user:ada',
  kind: 'person',
  handle: 'ada',
  name: 'Ada',
  avatar: null,
  profile: null,
}

export const BOB = { id: 'ob:user:bob', kind: 'person' as const, handle: 'bob', name: 'Bob', avatar: null }

let counter = 0
/** Random bytes that differ per call but repeat across runs. */
export const seeded = (n: number) => {
  counter++
  return Uint8Array.from({ length: n }, (_, i) => (counter * 31 + i * 7) & 0xff)
}

export function msg(
  p: Partial<Msg> & { id: string },
  by: { actor: string; handle: string } = { actor: ADA.actor, handle: 'ada' },
): Msg {
  return {
    version: Number(p.id) || 1,
    revision: Number(p.id) || 1,
    channel: 'dev',
    re: null,
    replyTo: null,
    text: `message ${p.id}`,
    author: { kind: 'person', handle: by.handle, name: by.handle, avatar: null, verified: true },
    by: { actor: by.actor, principal: by.actor, profile: null },
    labels: {},
    reactions: {},
    attachments: [],
    blocks: [],
    noSync: false,
    createdAt: `2026-11-19T12:00:${String(Number(p.id) % 60).padStart(2, '0')}.000Z`,
    editedAt: null,
    deleted: false,
    ...p,
  }
}

export function makeStore(opts: { storage?: KV | null } = {}) {
  const net = fakeApi()
  const time = fakeClock()
  const store = new BoardStore('general', {
    api: net.api,
    clock: time.clock,
    storage: opts.storage ?? null,
    random: seeded,
  })
  store.setMe(ADA)
  return { store, net, time }
}

/** Let awaited promise chains in the store run. */
export const flush = () => new Promise<void>((r) => setTimeout(r, 0))

export const httpError = (status: number, code: string, message: string) =>
  new ApiError(status, code, message)
