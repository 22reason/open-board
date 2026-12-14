/**
 * Live sockets in the DO. Owns: accepting `/_ob/live` upgrades, the per-socket subscription,
 * catching a new socket up from its cursor, and pushing each commit to every socket.
 *
 * Every socket is accepted with `ctx.acceptWebSocket` (hibernation). Its subscription lives in
 * `serializeAttachment`, so after the DO is evicted and woken by the next write, `publish` rebuilds
 * it from `ctx.getWebSockets()` without any client message. Clients never send on these sockets
 * except `ping`, which `setWebSocketAutoResponse` answers without waking the DO.
 *
 * Ordering: catch-up reads the log in pages of 200 scanned events, one page per turn. A socket
 * that hasn't reached the head is skipped by `publish`: its next page reads those commits from
 * the log. When a page reaches the head the socket goes live in that same turn, and from then on
 * `publish` runs synchronously right after each commit. The DO is single-threaded, so no commit
 * falls between catch-up and live: no gaps, no dupes.
 */

import { APP_REAUTH_MS, type AppFrame, type LiveMode, sseCursorChunk, sseEventChunk } from '../protocol/live'
import type { WireEvent } from '../protocol/wire'
import { type Access, type Can, compileFrom } from './access'
import type { Caller } from './auth'
import { type Filter, matchEvent, type ResolvedFilter } from './filters'
import type { Committed, Log, Seq } from './log'

export const PAGE = 200

/** The hibernation tag every socket of a principal carries, next to its credential hash. */
export const principalTag = (id: string) => `p:${id}`

/** The tag of a principal's parked watcher pulls (`mode=matches`). */
const matchesTag = (id: string) => `w:${id}`

/** What a socket remembers across hibernation. Everything needed to match and render. */
export interface Subscription {
  mode: LiveMode
  filter: Filter // as parsed; re-resolved after a wake (handles may gain actors)
  all: boolean
  can: Can[] // Access.toJSON(): principal can, then x-board-can
  principal: string
  actor: string
  credential: string // token hash: forget() closes these
  openedAt: number // app sockets get `bye: reauth` after 10 min
}

export interface FeedDeps {
  log: Log
  /** Committed -> wire event. `now`: render its message as it is now (for `last`). */
  render(c: Committed, now?: boolean): WireEvent
  /** `last=N`, rendered with each message as it is now, minus what it no longer carries. */
  latest(n: number, match: (c: Committed) => boolean): { events: WireEvent[]; cursor: Seq }
  resolve(filter: Filter, sub: { principal: string; actor: string }): ResolvedFilter
}

interface Live {
  sub: Subscription
  access: Access
  filter: ResolvedFilter
  /** The actor generation `filter` was resolved at. */
  gen: number
}

export class Feed {
  /** Rebuilt subscriptions, per wake. */
  private memo = new WeakMap<WebSocket, Live>()
  /** Sockets still catching up, and the last seq each has examined. */
  private catching = new Map<WebSocket, Seq>()
  /**
   * Bumped on every actor.seen commit. `by` and `mentions` resolve handles to actor ids, and a
   * handle gains ids when someone's profile first writes, so a filter resolved at an older
   * generation is resolved again before it matches anything.
   */
  private gen = 0

  constructor(
    private ctx: DurableObjectState,
    private deps: FeedDeps,
  ) {}

  /**
   * Called by http.ts for GET /_ob/live after auth and query validation succeeded. Returns the 101.
   *
   *   sse:  ': connected\n\nid: <start>\n\n', then catch-up: each event as a chunk, a bare `id:`
   *         after a skipped stretch.
   *   poll: scan <= 200 after `after`; matches, or more log than one scan reaches -> 'R{events,cursor}'
   *         and close. None -> park (the socket stays, hibernatable) and send 'C<cursor>'.
   *   app:  { t: 'start' } then catch-up frames, then live.
   * With `last`, the stream starts with the newest N matching events and goes on from the head.
   */
  open(
    caller: Caller,
    filter: Filter,
    resolved: ResolvedFilter,
    opts: { all: boolean; after: Seq; last: number | null; mode: LiveMode },
  ): Response {
    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    this.ctx.acceptWebSocket(server, [caller.credential, principalTag(caller.principal.id)])
    const sub: Subscription = {
      mode: opts.mode,
      filter,
      all: opts.all,
      can: caller.access.toJSON(),
      principal: caller.principal.id,
      actor: caller.actor.id,
      credential: caller.credential,
      openedAt: Date.now(),
    }
    server.serializeAttachment(sub)
    const live: Live = { sub, access: caller.access, filter: resolved, gen: this.gen }
    this.memo.set(server, live)
    const match = (c: Committed) => matchEvent(resolved, opts.all, caller.access, c)
    if (opts.last !== null) {
      const { events: rendered, cursor } = this.deps.latest(opts.last, match)
      if (opts.mode === 'sse') {
        send(
          server,
          `: connected\n\n${rendered.map(sseEventChunk).join('')}${sseCursorChunk(String(cursor))}`,
        )
      } else if (opts.mode === 'app') {
        send(server, json({ t: 'start', cursor: String(cursor) }))
        for (const event of rendered) send(server, json(this.appEvent(live, event, null)))
      } else {
        send(server, `R${JSON.stringify({ events: rendered, cursor: String(cursor) })}`)
        server.close(1000, 'answered')
      }
      return new Response(null, { status: 101, webSocket: client })
    }
    if (opts.mode === 'poll') {
      const { events, cursor } = this.deps.log.read(opts.after, match, PAGE)
      if (events.length || cursor < this.deps.log.head()) {
        send(
          server,
          `R${JSON.stringify({ events: events.map((c) => this.deps.render(c)), cursor: String(cursor) })}`,
        )
        server.close(1000, 'answered')
      } else {
        send(server, `C${cursor}`)
      }
      return new Response(null, { status: 101, webSocket: client })
    }
    if (opts.mode === 'sse') send(server, `: connected\n\n${sseCursorChunk(String(opts.after))}`)
    else send(server, json({ t: 'start', cursor: String(opts.after) }))
    this.catchUp(server, live, opts.after)
    return new Response(null, { status: 101, webSocket: client })
  }

  /**
   * A held pull of the caller's watcher matches. `ready`: something is pullable already, so it
   * answers at once. Else it parks until `nudge` names its principal.
   */
  parkMatches(caller: Caller, ready: boolean): Response {
    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    const id = caller.principal.id
    this.ctx.acceptWebSocket(server, [caller.credential, principalTag(id), matchesTag(id)])
    const sub: Subscription = {
      mode: 'matches',
      filter: { labels: [] },
      all: false,
      can: caller.access.toJSON(),
      principal: id,
      actor: caller.actor.id,
      credential: caller.credential,
      openedAt: Date.now(),
    }
    server.serializeAttachment(sub)
    if (ready) {
      send(server, 'R{}')
      server.close(1000, 'answered')
    } else {
      send(server, `C${this.deps.log.head()}`)
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  /** A principal's watchers have something to pull: answer its parked pulls. */
  nudge(principal: string): void {
    for (const ws of this.ctx.getWebSockets(matchesTag(principal))) {
      send(ws, 'R{}')
      try {
        ws.close(1000, 'answered')
      } catch {}
    }
  }

  /** One page of backlog; the next page in a later turn until the socket reaches the head. */
  private catchUp(ws: WebSocket, live: Live, after: Seq): void {
    this.refresh(live)
    const match = (c: Committed) => matchEvent(live.filter, live.sub.all, live.access, c)
    const { events, cursor } = this.deps.log.read(after, match, PAGE)
    if (cursor > after) this.deliver(ws, live, events, cursor)
    if (cursor < this.deps.log.head()) {
      this.catching.set(ws, cursor)
      setTimeout(() => {
        if (this.catching.get(ws) !== cursor) return
        try {
          this.catchUp(ws, live, cursor)
        } catch (error) {
          console.error('catch-up failed', error)
          this.catching.delete(ws)
          ws.close(1011, 'catch-up failed')
        }
      }, 0)
    } else {
      this.catching.delete(ws)
    }
  }

  /** Matched events (in order) and the last seq examined, to one socket in its mode. */
  private deliver(
    ws: WebSocket,
    live: Live,
    matched: Committed[],
    cursor: Seq,
    cache?: Map<Seq, WireEvent>,
  ): void {
    const render = (c: Committed) => {
      let event = cache?.get(c.seq)
      if (!event) {
        event = this.deps.render(c)
        cache?.set(c.seq, event)
      }
      return event
    }
    const lastMatched = matched.length ? matched[matched.length - 1]!.seq : null
    switch (live.sub.mode) {
      case 'sse': {
        let chunk = matched.map((c) => sseEventChunk(render(c))).join('')
        if (lastMatched !== cursor) chunk += sseCursorChunk(String(cursor))
        send(ws, chunk)
        return
      }
      case 'poll':
        if (matched.length) {
          send(ws, `R${JSON.stringify({ events: matched.map(render), cursor: String(cursor) })}`)
          ws.close(1000, 'answered')
        } else {
          send(ws, `C${cursor}`)
        }
        return
      case 'app':
        for (const c of matched) send(ws, json(this.appEvent(live, render(c), c)))
        if (lastMatched !== cursor) send(ws, json({ t: 'tick', cursor: String(cursor) }))
        return
    }
  }

  private appEvent(live: Live, event: WireEvent, c: Committed | null): AppFrame {
    const mine =
      c !== null &&
      c.type === 'message.posted' &&
      c.clientId !== null &&
      c.actor !== null &&
      (c.actor === live.sub.principal || c.actor.startsWith(`${live.sub.principal}+`))
    return mine ? { t: 'event', event, post: c.clientId! } : { t: 'event', event }
  }

  /**
   * After every commit, same turn. For each live socket: rebuild Access/ResolvedFilter from its
   * attachment (memoized per wake), match each committed event, and send its mode's frames. Each
   * event renders once per commit, whoever gets it.
   */
  publish(committed: Committed[]): void {
    const last = committed[committed.length - 1]!.seq
    const cache = new Map<Seq, WireEvent>()
    const now = Date.now()
    if (committed.some((c) => c.type === 'actor.seen')) this.gen++
    for (const ws of this.ctx.getWebSockets()) {
      if (this.catching.has(ws)) continue
      try {
        const live = this.liveOf(ws)
        if (!live || live.sub.mode === 'matches') continue
        if (live.sub.mode === 'app' && now - live.sub.openedAt > APP_REAUTH_MS) {
          send(ws, json({ t: 'bye', reason: 'reauth' }))
          ws.close(4000, 'reauth')
          continue
        }
        this.refresh(live)
        const matched = committed.filter((c) => matchEvent(live.filter, live.sub.all, live.access, c))
        this.deliver(ws, live, matched, last, cache)
      } catch (error) {
        console.error('publish to a socket failed', error)
      }
    }
  }

  /**
   * Directory revoked a token (tag: its hash) or disabled a principal (tag: principalTag):
   * close those sockets (app: 'bye revoked').
   */
  closeFor(tag: string): void {
    for (const ws of this.ctx.getWebSockets(tag)) {
      const live = this.liveOf(ws)
      if (live?.sub.mode === 'app') send(ws, json({ t: 'bye', reason: 'revoked' }))
      this.catching.delete(ws)
      try {
        ws.close(4001, 'revoked')
      } catch {}
    }
  }

  /** A socket closed: forget its catch-up. */
  closed(ws: WebSocket): void {
    this.catching.delete(ws)
  }

  private liveOf(ws: WebSocket): Live | null {
    const hit = this.memo.get(ws)
    if (hit) return hit
    const sub = ws.deserializeAttachment() as Subscription | null
    if (!sub) return null
    const access = compileFrom(sub.can)
    const live: Live = {
      sub,
      access,
      filter: this.deps.resolve(sub.filter, sub),
      gen: this.gen,
    }
    this.memo.set(ws, live)
    return live
  }

  private refresh(live: Live): void {
    if (live.gen === this.gen) return
    live.filter = this.deps.resolve(live.sub.filter, live.sub)
    live.gen = this.gen
  }
}

function send(ws: WebSocket, data: string): void {
  try {
    ws.send(data)
  } catch {}
}

const json = (frame: AppFrame) => JSON.stringify(frame)
