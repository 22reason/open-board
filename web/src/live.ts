/**
 * One app-mode live socket per open board: `<mount>/_ob/live?mode=app`, cookie auth.
 * Reconnects with backoff and resumes with `after=<last cursor>`; the DO replays what was missed.
 * `bye: reauth` (every 10 minutes) reconnects at once and quietly.
 */

import { type AppFrame, LIVE_PATH } from '../../src/protocol/live'

export type LiveStatus = 'connecting' | 'live' | 'offline'

export interface LiveOptions {
  mount: string
  /** Where to resume: the store's last cursor, or null for the head. */
  cursor: () => string | null
  onFrame: (f: AppFrame) => void
  onStatus: (s: LiveStatus) => void
  /** The first `start` after a connect that had no cursor: views loaded before it may have a gap. */
  onFresh?: () => void
  onRevoked?: () => void
  /**
   * After repeated failed connects with a cursor: asks the board over plain HTTP whether the
   * cursor is the problem. Only 'invalid' drops it; a network blip keeps the resume point.
   */
  probe?: (cursor: string) => Promise<'invalid' | 'ok' | 'unreachable'>
  WebSocket?: typeof WebSocket
  origin?: string
}

const delays = [250, 500, 1000, 2000, 4000, 8000]

export function liveUrl(origin: string, mount: string, after: string | null): string {
  const u = new URL(mount + LIVE_PATH, origin)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  u.searchParams.set('mode', 'app')
  if (after) u.searchParams.set('after', after)
  return u.toString()
}

export class Live {
  private ws: WebSocket | null = null
  private attempt = 0
  private failsWithCursor = 0
  private dropCursor = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private resumed = false

  constructor(private readonly o: LiveOptions) {}

  start() {
    this.stopped = false
    this.connect()
  }

  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onclose = null
      ws.onmessage = null
      ws.onerror = null
      ws.close()
    }
  }

  /** Reconnect now (tab visible again, `online`), unless a socket is already up. */
  poke() {
    if (this.stopped || this.ws) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.connect()
  }

  private connect() {
    const Ctor = this.o.WebSocket ?? WebSocket
    // A cursor the board refused (say, compacted away): start at the head and reload.
    const after = this.dropCursor ? null : this.o.cursor()
    this.resumed = after != null
    this.o.onStatus('connecting')
    let opened = false
    const ws = new Ctor(liveUrl(this.o.origin ?? location.origin, this.o.mount, after))
    this.ws = ws
    ws.onopen = () => {
      opened = true
    }
    ws.onmessage = (ev) => {
      let frame: AppFrame
      try {
        frame = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (frame.t === 'start') {
        this.attempt = 0
        this.failsWithCursor = 0
        this.dropCursor = false
        this.o.onStatus('live')
        this.o.onFrame(frame)
        if (!this.resumed) this.o.onFresh?.()
        return
      }
      if (frame.t === 'bye') {
        this.o.onFrame(frame)
        if (frame.reason === 'revoked') {
          this.stop()
          this.o.onRevoked?.()
        } else if (frame.reason === 'reauth') {
          this.attempt = 0
        }
        return
      }
      this.o.onFrame(frame)
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      if (this.stopped) return
      this.o.onStatus(this.attempt === 0 ? 'connecting' : 'offline')
      const d = delays[Math.min(this.attempt, delays.length - 1)]!
      this.attempt++
      const again = () => {
        if (this.stopped || this.timer) return
        this.timer = setTimeout(
          () => {
            this.timer = null
            this.connect()
          },
          d * (0.8 + Math.random() * 0.4),
        )
      }
      const refused = !opened && after != null
      if (refused) this.failsWithCursor++
      if (refused && this.failsWithCursor === 3 && this.o.probe) {
        this.o
          .probe(after)
          .then((r) => {
            if (r === 'invalid') this.dropCursor = true
            else this.failsWithCursor = 0 // ask again after three more
          })
          .catch(() => {})
          .finally(again)
      } else again()
    }
  }
}
