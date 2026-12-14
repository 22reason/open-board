/**
 * SPA state for one board: one normalized store fed by two sources.
 *
 *   server truth   messages by server ID, each the latest `version` seen from an HTTP answer or a
 *                  live frame (higher version wins; equal is a no-op, so echoes are idempotent)
 *   local intent   pending ops in an outbox, rendered as an overlay on top of server truth until
 *                  the server's answer or echo for that op arrives
 *
 * What the user sees = overlay(serverTruth, outbox). Nothing is rolled back: a failed op's overlay
 * disappears, the server truth underneath was never touched, and the op stays in the outbox marked
 * failed with a retry that reuses its idempotency key.
 *
 * Views read `rev`, one signal bumped after every change. The maps behind it are plain.
 */

import { batch, signal } from '@preact/signals'
import type { AppFrame } from '../../src/protocol/live'
import type { PostInput, WireEvent, WireThreadSummary } from '../../src/protocol/wire'
import { ApiError, type Transport } from './api'
import { canonicalEmoji } from './emoji'
import type { Actor, By, ChannelInfo, Me, Msg } from './types'

export type ClientId = `key:${string}:${string}` // key:<principal>:<32 hex>, the protocol's own form

export type Op =
  | {
      kind: 'post'
      key: ClientId
      input: PostInput & { id: ClientId }
      at: string
      author: Msg['author']
      by: By
    }
  /**
   * `revision` is the one the user saw. `rebase` takes the message's revision at send time
   * instead: set behind another pending edit or delete, after a reload, and on retry.
   */
  | { kind: 'edit'; key: string; id: string; text: string; revision: number; rebase?: boolean }
  | { kind: 'delete'; key: string; id: string; revision: number; rebase?: boolean }
  | { kind: 'react'; key: string; id: string; emoji: string; remove: boolean }
  | { kind: 'label'; key: string; id: string; set?: Record<string, string>; unset?: string[] }

/** queued: waiting for its lane or a retry; acked: the server took it, the overlay waits for its event. */
export type OpStatus = 'queued' | 'sending' | 'acked' | 'failed'

export interface Entry {
  op: Op
  status: OpStatus
  error?: string
  attempts: number
  retryAt?: number
}

export interface Summary {
  root: string
  replies: number
  last: string | null
  activity: string
}

/** A message as rendered: truth plus overlay. `key` stays the client ID once a post is confirmed. */
export type View = Msg & { key: string; pending?: 'sending' | 'failed'; error?: string; local?: boolean }

export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(t: unknown): void
}

export interface KV {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
  removeItem(k: string): void
}

export interface StoreDeps {
  api: Transport
  clock?: Clock
  storage?: KV | null
  random?: (n: number) => Uint8Array
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
}

/** How long an acked overlay waits for its event before the store refetches the message. */
export const SETTLE_MS = 4000
export const backoff = (attempts: number) => Math.min(10_000, 500 * 2 ** Math.max(0, attempts - 1))

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

export class BoardStore {
  readonly rev = signal(0)
  readonly me = signal<Me | null>(null)
  readonly channels = signal<ChannelInfo[]>([])
  readonly actors = signal<Actor[]>([])
  readonly outbox = signal<Entry[]>([])
  /** The last cursor any live frame carried: where a reconnect resumes. */
  cursor: string | null = null

  readonly msgs = new Map<string, Msg>()
  readonly summaries = new Map<string, Summary>()
  readonly lists = new Map<string, { loaded: boolean; older: string | null }>()
  readonly threads = new Map<string, { loaded: boolean; replies: string[] }>()
  /** client id -> server id, and back. The back map keeps a confirmed post's DOM key. */
  readonly aliases = new Map<string, string>()
  readonly keyOf = new Map<string, string>()
  readonly actorById = new Map<string, Actor>()

  private readonly api: Transport
  private readonly clock: Clock
  private readonly storage: KV | null
  private readonly random: (n: number) => Uint8Array
  private timer: unknown = null
  private settleTimers = new Map<string, unknown>()
  private opSeq = 0

  constructor(
    readonly board: string,
    deps: StoreDeps,
  ) {
    this.api = deps.api
    this.clock = deps.clock ?? realClock
    this.storage = deps.storage === undefined ? (globalThis.localStorage ?? null) : deps.storage
    this.random = deps.random ?? ((n) => crypto.getRandomValues(new Uint8Array(n)))
  }

  private bump() {
    this.rev.value++
  }

  // ---- identity -------------------------------------------------------------------------------

  setMe(me: Me) {
    this.me.value = me
    this.restore()
  }

  /** Mine to edit or delete: the same principal, and as a profile only what that profile wrote. */
  isMine(m: Msg): boolean {
    const me = this.me.value
    if (!me) return false
    if (m.by) return m.by.principal === me.principal && (me.profile == null || m.by.actor === me.actor)
    return m.author.id === me.actor
  }

  actorId(m: Msg): string | undefined {
    return m.by?.actor ?? m.author.id
  }

  setActors(list: Actor[]) {
    batch(() => {
      for (const a of list) this.actorById.set(a.id, a)
      this.actors.value = [...this.actorById.values()].sort((a, b) => a.handle.localeCompare(b.handle))
    })
  }

  private learnActor(m: Msg) {
    const id = this.actorId(m)
    if (!id || this.actorById.has(id)) return
    this.actorById.set(id, { ...m.author, id } as Actor)
    this.actors.value = [...this.actorById.values()].sort((a, b) => a.handle.localeCompare(b.handle))
  }

  // ---- server truth ---------------------------------------------------------------------------

  /** Version-guarded upsert. Returns 'new', 'updated', or 'stale' (equal or older: a no-op). */
  upsert(m: Msg): 'new' | 'updated' | 'stale' {
    const old = this.msgs.get(m.id)
    if (old && old.version >= m.version) return 'stale'
    batch(() => {
      this.msgs.set(m.id, m)
      this.index(m, old)
      this.learnActor(m)
      this.settle(m)
      this.bump()
    })
    return old ? 'updated' : 'new'
  }

  private index(m: Msg, old: Msg | undefined) {
    this.ensureChannel(m.channel)
    if (m.re == null) {
      if (!this.summaries.has(m.id))
        this.summaries.set(m.id, { root: m.id, replies: 0, last: null, activity: m.createdAt })
      return
    }
    const t = this.threads.get(m.re)
    if (t && !t.replies.includes(m.id)) {
      t.replies.push(m.id)
      t.replies.sort((a, b) => this.order(a, b))
    }
    const s = this.summaries.get(m.re)
    if (!s) return
    if (!old && !m.deleted) {
      const last = s.last ? this.msgs.get(s.last) : undefined
      // Only a reply newer than the summary's latest is news: an older one is already counted.
      if (!last || (m.id !== last.id && m.createdAt >= last.createdAt)) {
        s.replies++
        s.last = m.id
        if (m.createdAt > s.activity) s.activity = m.createdAt
      }
    } else if (old && !old.deleted && m.deleted) {
      s.replies = Math.max(0, s.replies - 1)
      if (s.last === m.id) s.last = this.latestReply(m.re)
    }
  }

  private order(a: string, b: string): number {
    const x = this.msgs.get(a)
    const y = this.msgs.get(b)
    if (!x || !y) return 0
    return x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : 0
  }

  private latestReply(root: string): string | null {
    const t = this.threads.get(root)
    if (!t) return null
    for (let i = t.replies.length - 1; i >= 0; i--) {
      const m = this.msgs.get(t.replies[i]!)
      if (m && !m.deleted) return m.id
    }
    return null
  }

  ensureChannel(path: string) {
    if (this.channels.value.some((c) => c.path === path)) return
    this.channels.value = [...this.channels.value, { path }].sort((a, b) => a.path.localeCompare(b.path))
  }

  setChannels(list: ChannelInfo[]) {
    const seen = new Map(this.channels.value.map((c) => [c.path, c]))
    for (const c of list) seen.set(c.path, c)
    this.channels.value = [...seen.values()].sort((a, b) => a.path.localeCompare(b.path))
  }

  /**
   * After the live socket restarts at the head, nothing cached can be trusted to be complete:
   * every channel list and thread reloads when next shown. Cached rows keep rendering meanwhile.
   */
  invalidate() {
    batch(() => {
      for (const [k, l] of this.lists) this.lists.set(k, { ...l, loaded: false })
      for (const [k, t] of this.threads) this.threads.set(k, { ...t, loaded: false })
      this.bump()
    })
  }

  /** A `GET /threads` page. The server's counts replace what live events added. */
  applyThreads(channel: string, page: { threads: WireThreadSummary[]; older?: string | null }, more = false) {
    batch(() => {
      for (const t of page.threads) {
        const root = t.message as unknown as Msg
        const last = t.last as unknown as Msg | null
        this.upsert(root)
        if (last) this.upsert(last)
        this.summaries.set(root.id, {
          root: root.id,
          replies: t.replies,
          last: last?.id ?? null,
          activity: (last ?? root).createdAt,
        })
      }
      const prev = this.lists.get(channel)
      this.lists.set(channel, { loaded: true, older: more || !prev ? (page.older ?? null) : prev.older })
      this.bump()
    })
  }

  /** A `GET /messages/:id` answer: the root and its replies. */
  applyThread(body: { message: Msg; replies: Msg[] }, complete: boolean) {
    batch(() => {
      const root = body.message
      this.upsert(root)
      for (const r of body.replies) this.upsert(r)
      const ids = new Set(this.threads.get(root.id)?.replies ?? [])
      for (const r of body.replies) ids.add(r.id)
      const replies = [...ids].sort((a, b) => this.order(a, b))
      this.threads.set(root.id, { loaded: true, replies })
      const s = this.summaries.get(root.id)
      const live = replies.filter((id) => !this.msgs.get(id)?.deleted)
      if (complete) {
        this.summaries.set(root.id, {
          root: root.id,
          replies: live.length,
          last: live.at(-1) ?? null,
          activity: (live.length ? this.msgs.get(live.at(-1)!)! : root).createdAt,
        })
      } else if (!s) {
        this.summaries.set(root.id, {
          root: root.id,
          replies: live.length,
          last: live.at(-1) ?? null,
          activity: root.createdAt,
        })
      }
      this.bump()
    })
  }

  // ---- live -----------------------------------------------------------------------------------

  /** Apply one live frame. Version-guarded upsert; ticks only move the cursor. */
  onFrame(frame: AppFrame) {
    switch (frame.t) {
      case 'start':
      case 'tick':
        this.cursor = frame.cursor
        return
      case 'event':
        this.cursor = frame.event.cursor
        this.onEvent(frame.event, frame.post)
        return
      case 'bye':
        return
    }
  }

  onEvent(event: WireEvent, post?: string) {
    if (event.type === 'channel.created') {
      const path = (event.payload as { channel?: string }).channel
      if (path) this.ensureChannel(path)
      return
    }
    const m = event.message as unknown as Msg | undefined
    if (!m) return
    if (event.type === 'message.posted') this.fresh(m)
    if (post && event.type === 'message.posted') this.confirm(post as ClientId, m)
    else this.upsert(m)
  }

  /** A root seen as it's posted has no replies yet: its thread is complete and empty. */
  private fresh(m: Msg) {
    if (m.re == null && !this.msgs.has(m.id) && !this.threads.has(m.id))
      this.threads.set(m.id, { loaded: true, replies: [] })
  }

  // ---- outbox ---------------------------------------------------------------------------------

  private newKey(): string {
    return `op${++this.opSeq}:${hex(this.random(4))}`
  }

  clientId(): ClientId {
    const me = this.me.value
    if (!me) throw new Error('not signed in')
    return `key:${me.principal}:${hex(this.random(16))}`
  }

  /**
   * The composer's call:
   *
   *   const onSubmit = (text: string) => store.post({ channel, text })
   *
   * renders the message at once with a "sending" state, then quietly becomes the real message
   * (same DOM node: rendered under its client ID until and after it's aliased).
   */
  post(draft: Omit<PostInput, 'id'>): ClientId {
    const me = this.me.value
    if (!me) throw new Error('not signed in')
    const key = this.clientId()
    this.enqueue({
      kind: 'post',
      key,
      input: { ...draft, id: key },
      at: new Date(this.clock.now()).toISOString(),
      author: { kind: me.kind, handle: me.handle, name: me.name, avatar: me.avatar, id: me.actor },
      by: { actor: me.actor, principal: me.principal, profile: me.profile },
    })
    return key
  }

  edit(id: string, text: string) {
    const m = this.msgs.get(this.aliases.get(id) ?? id)
    if (!m) return
    const rebase = this.writing(m.id) || undefined
    this.enqueue({ kind: 'edit', key: this.newKey(), id: m.id, text, revision: m.revision, rebase })
  }

  remove(id: string) {
    const m = this.msgs.get(this.aliases.get(id) ?? id)
    if (!m) return
    const rebase = this.writing(m.id) || undefined
    this.enqueue({ kind: 'delete', key: this.newKey(), id: m.id, revision: m.revision, rebase })
  }

  /** An edit or delete of this message that hasn't failed is still in the outbox. */
  private writing(id: string, except?: string): boolean {
    return this.outbox.value.some(
      (e) =>
        (e.op.kind === 'edit' || e.op.kind === 'delete') &&
        e.op.key !== except &&
        e.status !== 'failed' &&
        (this.aliases.get(e.op.id) ?? e.op.id) === id,
    )
  }

  /** Toggle: adds the reaction, or removes it when the visible message already has it from me. */
  react(id: string, name: string, remove?: boolean) {
    const me = this.me.value
    const v = this.view(id)
    if (!me || !v) return
    const emoji = canonicalEmoji(name)
    const has = v.reactions[emoji]?.includes(me.actor) ?? false
    this.enqueue({ kind: 'react', key: this.newKey(), id, emoji, remove: remove ?? has })
  }

  label(id: string, set?: Record<string, string>, unset?: string[]) {
    if (!set && !unset?.length) return
    this.enqueue({
      kind: 'label',
      key: this.newKey(),
      id,
      ...(set ? { set } : {}),
      ...(unset?.length ? { unset } : {}),
    })
  }

  /** Persist the outbox and drain it: one op in flight per thread, many across threads. */
  enqueue(op: Op) {
    this.outbox.value = [...this.outbox.value, { op, status: 'queued', attempts: 0 }]
    this.persist()
    this.pump()
  }

  retry(key: string) {
    const e = this.entry(key)
    if (!e) return
    // A refused edit or delete (409 revision_conflict) retries against the message as it is now.
    const op = e.op.kind === 'edit' || e.op.kind === 'delete' ? { ...e.op, rebase: true } : e.op
    this.outbox.value = this.outbox.value.map((x) =>
      x.op.key === key ? { ...x, op, status: 'queued', error: undefined, retryAt: undefined } : x,
    )
    this.persist()
    this.pump()
  }

  discard(key: string) {
    this.drop(key)
  }

  /** Send everything due now. Called after every change and on reconnect / `online`. */
  pump(force = false) {
    const now = this.clock.now()
    const busy = new Set<string>()
    // Messages with an edit or delete the server took but whose event hasn't landed: the next
    // edit or delete of that message waits for the revision it produces.
    const unsettled = new Set<string>()
    for (const e of this.outbox.value) {
      if (e.status === 'sending') busy.add(this.lane(e.op))
      if (e.status === 'acked' && (e.op.kind === 'edit' || e.op.kind === 'delete'))
        unsettled.add(this.aliases.get(e.op.id) ?? e.op.id)
    }
    let next = Number.POSITIVE_INFINITY
    for (const e of this.outbox.value) {
      if (e.status !== 'queued') continue
      const lane = this.lane(e.op)
      if (busy.has(lane)) continue
      busy.add(lane)
      if (
        (e.op.kind === 'edit' || e.op.kind === 'delete') &&
        unsettled.has(this.aliases.get(e.op.id) ?? e.op.id)
      )
        continue
      if (!force && e.retryAt && e.retryAt > now) {
        next = Math.min(next, e.retryAt)
        continue
      }
      this.send(e)
    }
    if (this.timer) this.clock.clearTimeout(this.timer)
    this.timer = null
    if (next !== Number.POSITIVE_INFINITY) this.timer = this.clock.setTimeout(() => this.pump(), next - now)
  }

  rootOf(id: string): string {
    const real = this.aliases.get(id) ?? id
    return this.msgs.get(real)?.re ?? real
  }

  private lane(op: Op): string {
    if (op.kind === 'post') return op.input.re ? this.rootOf(op.input.re) : op.key
    // A reaction or label on a post still in the outbox waits behind that post.
    const pending = this.entry(op.id)
    if (pending?.op.kind === 'post') return this.lane(pending.op)
    return this.rootOf(op.id)
  }

  private async send(e: Entry) {
    const { op } = e
    this.patch(op.key, { status: 'sending', attempts: e.attempts + 1 })
    try {
      if (op.kind === 'post') {
        // A reply to a thread that was still pending when it was written: its root has landed by
        // now (same lane, so it went first), under the server's ID.
        const re = op.input.re ? (this.aliases.get(op.input.re) ?? op.input.re) : undefined
        const res = await this.api.post<{ message: Msg }>('/messages', re ? { ...op.input, re } : op.input)
        this.confirm(op.key, res.message)
      } else {
        // Awaits only when there is something to fetch, so the request goes out in this turn.
        const known = this.aliases.get(op.id) ?? op.id
        const real = known.startsWith('key:') && !this.entry(known) ? await this.resolve(op.id) : known
        let revision = op.kind === 'edit' || op.kind === 'delete' ? op.revision : 0
        if ((op.kind === 'edit' || op.kind === 'delete') && op.rebase) {
          if (!this.msgs.has(real)) await this.loadThread(real)
          revision = this.msgs.get(real)?.revision ?? op.revision
          this.rewrite(op.key, { ...op, revision, rebase: false })
        }
        const id = encodeURIComponent(real)
        const res =
          op.kind === 'edit'
            ? await this.api.post<unknown>(`/messages/${id}/edit`, { text: op.text, revision })
            : op.kind === 'delete'
              ? await this.api.post<unknown>(`/messages/${id}/delete`, { revision })
              : op.kind === 'react'
                ? await this.api.post<unknown>(`/messages/${id}/reactions`, {
                    emoji: op.emoji,
                    ...(op.remove ? { remove: true } : {}),
                  })
                : await this.api.post<unknown>(`/messages/${id}/labels`, {
                    ...(op.set ? { set: op.set } : {}),
                    ...(op.unset ? { unset: op.unset } : {}),
                  })
        this.acked((this.entry(op.key)?.op ?? op) as Exclude<Op, { kind: 'post' }>, res)
      }
    } catch (err) {
      await this.failed(op, err)
    }
    this.pump()
  }

  /**
   * The server id for a message an op names. A client id resolves through the aliases, or, for
   * one confirmed in an earlier session with no pending post here, through GET /posts/:id.
   */
  private async resolve(id: string): Promise<string> {
    const known = this.aliases.get(id)
    if (known) return known
    if (!id.startsWith('key:') || this.entry(id)) return id
    const res = await this.api.get<{ message: Msg }>(`/posts/${encodeURIComponent(id)}`)
    this.aliases.set(id, res.message.id)
    if (!this.keyOf.has(res.message.id)) this.keyOf.set(res.message.id, id)
    this.upsert(res.message)
    return res.message.id
  }

  private rewrite(key: string, op: Op) {
    this.outbox.value = this.outbox.value.map((e) => (e.op.key === key ? { ...e, op } : e))
    this.persist()
  }

  private async failed(op: Op, err: unknown) {
    const e = err instanceof ApiError ? err : new ApiError(0, 'network', String(err))
    if (op.kind === 'post' && e.code === 'duplicate_id') {
      // A retry raced its own first attempt: the post landed, read it back.
      try {
        const res = await this.api.get<{ message: Msg }>(`/posts/${encodeURIComponent(op.key)}`)
        this.confirm(op.key, res.message)
        return
      } catch {
        // someone else's id, or another thread's: report the original error
      }
    }
    const entry = this.entry(op.key)
    if (!entry) return
    if (e.retryable) {
      this.patch(op.key, {
        status: 'queued',
        error: e.message,
        retryAt: this.clock.now() + backoff(entry.attempts),
      })
    } else {
      this.patch(op.key, { status: 'failed', error: e.message, retryAt: undefined })
    }
  }

  /**
   * Whichever arrives first wins, the other is a no-op:
   *   - the HTTP 201 answer for the post
   *   - the live frame { t: 'event', event: message.posted, post: clientId }
   */
  confirm(clientId: ClientId, message: Msg) {
    batch(() => {
      this.fresh(message)
      this.aliases.set(clientId, message.id)
      if (!this.keyOf.has(message.id)) this.keyOf.set(message.id, clientId)
      this.upsert(message)
      this.drop(clientId)
      // Ops that named the post by its client id now name the server id, so a reload sends
      // them to the right place: the alias map lives in memory only.
      if (this.outbox.value.some((e) => (e.op.kind === 'post' ? e.op.input.re : e.op.id) === clientId)) {
        this.outbox.value = this.outbox.value.map((e) => {
          const op = e.op
          if (op.kind === 'post')
            return op.input.re === clientId
              ? { ...e, op: { ...op, input: { ...op.input, re: message.id } } }
              : e
          return op.id === clientId ? { ...e, op: { ...op, id: message.id } } : e
        })
        this.persist()
      }
    })
  }

  private acked(op: Exclude<Op, { kind: 'post' }>, res: unknown) {
    const m = (res as { message?: Msg } | null)?.message
    if (m && typeof m === 'object' && 'version' in m) this.upsert(m)
    if (!this.entry(op.key)) return
    const truth = this.msgs.get(this.aliases.get(op.id) ?? op.id)
    if (truth && reflects(op, truth, this.me.value?.actor)) {
      this.drop(op.key)
      return
    }
    this.patch(op.key, { status: 'acked', error: undefined })
    // No event within SETTLE_MS (socket down, or someone undid it at once): read the truth.
    this.settleTimers.set(
      op.key,
      this.clock.setTimeout(() => {
        this.settleTimers.delete(op.key)
        if (!this.entry(op.key)) return
        // Read first, then drop: a chained edit sends at the revision this read brings.
        void this.loadThread(this.rootOf(op.id))
          .catch(() => {})
          .finally(() => {
            this.drop(op.key)
            this.pump()
          })
      }, SETTLE_MS),
    )
  }

  /** On new truth: drop the acked overlays it now reflects. */
  private settle(m: Msg) {
    const me = this.me.value?.actor
    const done = this.outbox.value.filter(
      (e) =>
        e.status === 'acked' &&
        e.op.kind !== 'post' &&
        (this.aliases.get(e.op.id) ?? e.op.id) === m.id &&
        reflects(e.op, m, me),
    )
    for (const e of done) this.drop(e.op.key)
    if (done.length) this.pump()
  }

  private entry(key: string) {
    return this.outbox.value.find((e) => e.op.key === key)
  }

  private patch(key: string, p: Partial<Entry>) {
    this.outbox.value = this.outbox.value.map((e) => (e.op.key === key ? { ...e, ...p } : e))
    this.persist()
  }

  private drop(key: string) {
    const t = this.settleTimers.get(key)
    if (t) this.clock.clearTimeout(t)
    this.settleTimers.delete(key)
    if (!this.entry(key)) return
    this.outbox.value = this.outbox.value.filter((e) => e.op.key !== key)
    this.persist()
  }

  private storageKey() {
    const me = this.me.value
    return me ? `ob:outbox:${this.board}:${me.principal}` : null
  }

  private persist() {
    const k = this.storageKey()
    if (!k || !this.storage) return
    const keep = this.outbox.value.filter((e) => e.status !== 'acked')
    try {
      if (keep.length)
        this.storage.setItem(
          k,
          JSON.stringify(keep.map((e) => ({ op: e.op, status: e.status, error: e.error }))),
        )
      else this.storage.removeItem(k)
    } catch {
      // storage full or blocked: the outbox still works for this page
    }
  }

  private restore() {
    const k = this.storageKey()
    if (!k || !this.storage) return
    let saved: { op: Op; status: OpStatus; error?: string }[] = []
    try {
      saved = JSON.parse(this.storage.getItem(k) ?? '[]')
    } catch {
      return
    }
    if (!Array.isArray(saved) || !saved.length) return
    const have = new Set(this.outbox.value.map((e) => e.op.key))
    const add: Entry[] = saved
      .filter((s) => s?.op?.key && !have.has(s.op.key))
      .map((s) => ({
        // An edit or delete from an earlier session may have landed since: rebase it.
        op: s.op.kind === 'edit' || s.op.kind === 'delete' ? { ...s.op, rebase: true } : s.op,
        status: s.status === 'failed' ? 'failed' : 'queued',
        error: s.error,
        attempts: 0,
      }))
    if (!add.length) return
    this.outbox.value = [...this.outbox.value, ...add]
    this.pump()
  }

  // ---- reads ----------------------------------------------------------------------------------

  loadMe(): Promise<Me> {
    return this.api.get<Me>('/me')
  }

  async loadChannels() {
    let after: string | undefined
    for (let i = 0; i < 20; i++) {
      const page = await this.api.get<{ channels: ChannelInfo[]; next?: string | null }>('/channels', {
        limit: 500,
        after,
      })
      this.setChannels(page.channels)
      if (!page.next) break
      after = page.next
    }
  }

  async loadActors() {
    const res = await this.api.get<{ actors: Actor[] }>('/actors')
    this.setActors(res.actors)
  }

  async loadThreads(channel: string, more = false) {
    const prev = this.lists.get(channel)
    if (more && !prev?.older) return
    const page = await this.api.get<{ threads: WireThreadSummary[]; older?: string | null }>('/threads', {
      channel,
      limit: 50,
      before: more ? prev!.older! : undefined,
    })
    this.applyThreads(channel, page, more)
  }

  /** Server-side filter: answers the matching roots, in activity order, newest first. */
  async search(query: Record<string, string | string[] | undefined>): Promise<string[]> {
    const page = await this.api.get<{ threads: WireThreadSummary[] }>('/threads', { ...query, limit: 100 })
    batch(() => {
      for (const t of page.threads) {
        this.upsert(t.message as unknown as Msg)
        if (t.last) this.upsert(t.last as unknown as Msg)
        if (!this.summaries.has(t.message.id) || this.lists.get(t.message.channel)?.loaded !== true)
          this.summaries.set(t.message.id, {
            root: t.message.id,
            replies: t.replies,
            last: t.last?.id ?? null,
            activity: (t.last ?? t.message).createdAt,
          })
      }
    })
    return page.threads.map((t) => t.message.id).reverse()
  }

  async loadThread(id: string): Promise<string> {
    const body = await this.api.get<{ message: Msg; replies: Msg[] }>(`/messages/${encodeURIComponent(id)}`, {
      limit: 500,
    })
    this.applyThread(body, body.replies.length < 500)
    return body.message.id
  }

  // ---- views ----------------------------------------------------------------------------------

  /** One message, server truth with every live op on it applied. Pending posts by client ID. */
  view(id: string): View | undefined {
    const real = this.aliases.get(id) ?? id
    const truth = this.msgs.get(real)
    let v: View
    if (truth) v = { ...truth, key: this.keyOf.get(real) ?? real }
    else {
      const e = this.entry(id)
      if (e?.op.kind !== 'post') return undefined
      v = this.pendingPost(e)
    }
    const me = this.me.value?.actor
    for (const e of this.outbox.value) {
      const op = e.op
      if (op.kind === 'post' || e.status === 'failed') continue
      if ((this.aliases.get(op.id) ?? op.id) !== real) continue
      v = apply(v, op, me, e.status !== 'acked')
    }
    return v
  }

  private pendingPost(e: Entry): View {
    const op = e.op as Extract<Op, { kind: 'post' }>
    return {
      id: op.key,
      key: op.key,
      version: 0,
      revision: 0,
      channel: op.input.channel ?? this.msgs.get(op.input.re ?? '')?.channel ?? '',
      re: op.input.re ?? null,
      replyTo: null,
      text: op.input.text,
      author: op.author,
      by: op.by,
      labels: op.input.labels ?? {},
      reactions: {},
      attachments: [],
      blocks: [],
      noSync: false,
      createdAt: op.at,
      editedAt: null,
      deleted: false,
      pending: e.status === 'failed' ? 'failed' : 'sending',
      error: e.status === 'failed' ? e.error : undefined,
      local: true,
    }
  }

  /** A channel's threads, newest activity first, with pending new threads on top. */
  channelThreads(channel: string): { root: View; summary: Summary }[] {
    const rows: { root: View; summary: Summary }[] = []
    for (const s of this.summaries.values()) {
      const m = this.msgs.get(s.root)
      if (!m || m.channel !== channel) continue
      const root = this.view(s.root)!
      if (root.deleted && s.replies === 0) continue
      rows.push({ root, summary: s })
    }
    rows.sort((a, b) =>
      a.summary.activity < b.summary.activity ? 1 : a.summary.activity > b.summary.activity ? -1 : 0,
    )
    const pending = this.pendingPosts((op) => !op.input.re && op.input.channel === channel)
    return [
      ...pending.reverse().map((root) => ({
        root,
        summary: { root: root.id, replies: 0, last: null, activity: root.createdAt },
      })),
      ...rows,
    ]
  }

  /** The thread rooted at `root`: root, replies in order, then pending replies. */
  thread(root: string): View[] {
    const r = this.view(root)
    if (!r) return []
    const out: View[] = [r]
    for (const id of this.threads.get(r.id)?.replies ?? []) {
      const v = this.view(id)
      if (v) out.push(v)
    }
    out.push(...this.pendingPosts((op) => !!op.input.re && this.rootOf(op.input.re) === r.id))
    return out
  }

  private pendingPosts(pred: (op: Extract<Op, { kind: 'post' }>) => boolean): View[] {
    const out: View[] = []
    for (const e of this.outbox.value) if (e.op.kind === 'post' && pred(e.op)) out.push(this.pendingPost(e))
    return out
  }

  /** Failed edits, reactions and labels, for the error tray. */
  failures(): Entry[] {
    return this.outbox.value.filter((e) => e.op.kind !== 'post' && e.status === 'failed')
  }
}

/** Does this server state already carry the op's effect? */
export function reflects(op: Exclude<Op, { kind: 'post' }>, m: Msg, me: string | undefined): boolean {
  switch (op.kind) {
    case 'edit':
      return m.revision !== op.revision
    case 'delete':
      return m.deleted
    case 'react':
      return (m.reactions[op.emoji]?.includes(me ?? '') ?? false) === !op.remove
    case 'label':
      return (
        Object.entries(op.set ?? {}).every(([k, v]) => m.labels[k] === v) &&
        (op.unset ?? []).every((k) => !(k in m.labels))
      )
  }
}

function apply(v: View, op: Exclude<Op, { kind: 'post' }>, me: string | undefined, sending: boolean): View {
  const pending = sending ? ('sending' as const) : v.pending
  switch (op.kind) {
    case 'edit':
      return { ...v, text: op.text, editedAt: v.editedAt ?? new Date().toISOString(), pending }
    case 'delete':
      return { ...v, deleted: true, pending }
    case 'react': {
      if (!me) return v
      const list = (v.reactions[op.emoji] ?? []).filter((a) => a !== me)
      const reactions = { ...v.reactions }
      if (op.remove) {
        if (list.length) reactions[op.emoji] = list
        else delete reactions[op.emoji]
      } else reactions[op.emoji] = [...list, me]
      return { ...v, reactions }
    }
    case 'label': {
      const labels = { ...v.labels, ...op.set }
      for (const k of op.unset ?? []) delete labels[k]
      return { ...v, labels }
    }
  }
}
