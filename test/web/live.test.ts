import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Live, type LiveStatus, liveUrl } from '../../web/src/live'

class FakeSocket {
  static all: FakeSocket[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  constructor(readonly url: string) {
    FakeSocket.all.push(this)
  }
  open() {
    this.onopen?.()
  }
  frame(f: unknown) {
    this.onmessage?.({ data: JSON.stringify(f) })
  }
  drop() {
    this.onclose?.()
  }
  close() {
    this.closed = true
  }
}

let cursor: string | null = null
const statuses: LiveStatus[] = []
const frames: unknown[] = []
let fresh = 0
let revoked = 0
let probe: (c: string) => Promise<'invalid' | 'ok' | 'unreachable'> = async () => 'ok'
const probes: string[] = []

function start() {
  const live = new Live({
    mount: '/api/board',
    origin: 'https://b.example',
    cursor: () => cursor,
    onFrame: (f) => {
      frames.push(f)
      if ('cursor' in f) cursor = f.cursor
      if (f.t === 'event') cursor = f.event.cursor
    },
    onStatus: (s) => statuses.push(s),
    onFresh: () => fresh++,
    onRevoked: () => revoked++,
    probe: (c) => {
      probes.push(c)
      return probe(c)
    },
    WebSocket: FakeSocket as unknown as typeof WebSocket,
  })
  live.start()
  return live
}

const last = () => FakeSocket.all.at(-1)!
const after = (s: FakeSocket) => new URL(s.url).searchParams.get('after')

beforeEach(() => {
  vi.useFakeTimers()
  FakeSocket.all = []
  cursor = null
  statuses.length = 0
  frames.length = 0
  fresh = 0
  revoked = 0
  probes.length = 0
  probe = async () => 'ok'
})
afterEach(() => vi.useRealTimers())

describe('live socket', () => {
  it('builds the app-mode URL under the mount', () => {
    expect(liveUrl('https://b.example', '/api/boards/ops', '42')).toBe(
      'wss://b.example/api/boards/ops/_ob/live?mode=app&after=42',
    )
    expect(liveUrl('http://127.0.0.1:8789', '/api/board', null)).toBe(
      'ws://127.0.0.1:8789/api/board/_ob/live?mode=app',
    )
  })

  it('starts at the head, then resumes after the last cursor when the socket drops', () => {
    start()
    const first = last()
    expect(after(first)).toBeNull()
    first.open()
    first.frame({ t: 'start', cursor: '10' })
    expect(fresh).toBe(1)
    expect(statuses.at(-1)).toBe('live')
    first.frame({ t: 'tick', cursor: '11' })
    first.drop()
    vi.advanceTimersByTime(400)
    const second = last()
    expect(second).not.toBe(first)
    expect(after(second)).toBe('11')
    second.open()
    second.frame({ t: 'start', cursor: '11' })
    expect(fresh).toBe(1) // a resume replays, nothing to reload
  })

  it('backs off while the board is unreachable', () => {
    start()
    last().drop()
    vi.advanceTimersByTime(400)
    expect(FakeSocket.all).toHaveLength(2)
    last().drop()
    vi.advanceTimersByTime(400)
    expect(FakeSocket.all).toHaveLength(2)
    vi.advanceTimersByTime(400)
    expect(FakeSocket.all).toHaveLength(3)
    expect(statuses).toContain('offline')
  })

  it('reconnects at once after bye: reauth, and stops for good on revoked', () => {
    start()
    last().open()
    last().frame({ t: 'start', cursor: '5' })
    last().frame({ t: 'bye', reason: 'reauth' })
    last().drop()
    vi.advanceTimersByTime(300)
    expect(FakeSocket.all).toHaveLength(2)
    expect(after(last())).toBe('5')
    last().open()
    last().frame({ t: 'bye', reason: 'revoked' })
    expect(revoked).toBe(1)
    expect(last().closed).toBe(true)
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.all).toHaveLength(2)
  })

  it('keeps the resume cursor through failed connects while the board is unreachable', async () => {
    cursor = '41'
    probe = async () => 'unreachable'
    start()
    for (let i = 0; i < 5; i++) {
      expect(after(last())).toBe('41')
      last().drop()
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(after(last())).toBe('41')
    expect(probes.length).toBeGreaterThan(0)
  })

  it('drops the cursor only when the board says it is invalid, then starts fresh', async () => {
    cursor = 'stale'
    probe = async () => 'invalid'
    start()
    for (let i = 0; i < 3; i++) {
      expect(after(last())).toBe('stale')
      last().drop()
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(probes).toEqual(['stale'])
    expect(after(last())).toBeNull()
    last().open()
    last().frame({ t: 'start', cursor: '99' })
    expect(fresh).toBe(1)
  })
})
