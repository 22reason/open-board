/**
 * Registered watchers: a caller's named tails, matched by the board against every event, and
 * pulled by the caller (`GET /watchers/matches`). open-board wakes nothing, so every caller pulls.
 *
 *   register   POST /watchers replaces the caller's registration. Each tail is parsed as `vb tail`
 *              parses it (tail.ts); a watcher dropped from it loses the matches it left behind.
 *   match      inside the write transaction (Log.onCommitting), so a match commits with its
 *              event or not at all. Each event is matched with the feed's own matchEvent, on the
 *              facets the log keeps (before or after), with the owner's access. A watcher's own
 *              writes (`<owner>+<id>`) never match it, but for a schedule's sends.
 *   pull       each (watcher, thread) queue's oldest match, when no lease holds it and its retry
 *              wait is over, leased for 5 minutes. Reads the owner's queue heads, never the log
 *              beyond one event per match handed out.
 *   ack        done or skip: gone. An error: tried again after 1 s, doubling to 30 s. The 5th
 *              try that fails (an error, or a lease that ran out) records `watch.failed`.
 *
 * Cost per write: one matchEvent per event per watcher, all in memory (compiled once per wake
 * and after a register), plus one INSERT per match. At most 256 watchers per board keeps that
 * under the free plan's 10 ms.
 */

import type { WireEvent } from '../protocol/wire'
import { HttpError } from '../protocol/wire'
import { type Access, type Can, compileFrom } from './access'
import type { Caller } from './auth'
import { type Filter, matchEvent, type ResolvedFilter } from './filters'
import type { Committed, Log } from './log'
import { parseTail } from './tail'

export const WATCHERS_PER_REGISTRATION = 64
export const WATCHERS_PER_BOARD = 256
export const LEASE_MS = 300_000
export const TRIES = 5
/** Matches one owner may have waiting. Past it, new matches for that owner are dropped and logged. */
export const PENDING_MAX = 10_000
export const PULL_LIMIT_DEFAULT = 10
export const PULL_LIMIT_MAX = 50
export const PULL_WAIT_MAX_S = 25
/** Failures kept per owner, newest first. */
const FAILURES_KEPT = 100

/** After the nth failed try, wait 1 s, doubling to 30 s. */
export const retryDelay = (attempts: number) => Math.min(30_000, 1000 * 2 ** (attempts - 1))

/** Watcher IDs are profile names: a letter, then up to 31 letters, digits, and hyphens. */
export const WATCHER_ID = /^[A-Za-z][A-Za-z0-9-]{0,31}$/

export interface RegistrationView {
  owner: string
  url: null
  watch: Record<string, { tail: string }>
  sync: { key: string; platform: string }[]
  hash: string
}

export interface MatchView {
  id: string
  watcher: string
  thread: string
  lease: string
  attempt: number
  event: WireEvent
}

export interface WatchersDeps {
  readonly log: Log
  /** Handles to actor IDs and `re` to its thread, as the feed resolves them. */
  resolve(filter: Filter, me: string): ResolvedFilter
  render(c: Committed): WireEvent
}

interface RegistrationRow {
  owner: string
  watch: string // JSON { id: { tail } }
  hash: string
  can: string // JSON Can[]: the owner's access, refreshed on each register and pull
  [key: string]: SqlStorageValue
}

interface MatchRow {
  id: number
  owner: string
  watcher: string
  thread: number
  seq: number
  attempts: number
  lease: string | null
  lease_until: number | null
  retry_at: number | null
  head: number // 1: its queue's oldest match, the only one a pull may take
  [key: string]: SqlStorageValue
}

interface Compiled {
  owner: string
  id: string
  /** Its writes: `<owner>+<id>`, as a profile named for it. */
  actor: string
  filter: Filter
  resolved: ResolvedFilter
  all: boolean
  access: Access
}

const badWatcher = (message: string) => new HttpError(400, 'bad_watcher', message)
const noMatch = (id: string) => new HttpError(404, 'no_match', `no match ${id} is waiting for this token`)

/** Refused for a caller narrowed with x-board-can: its registration is its principal's. */
export function ownWatchers(caller: Caller): void {
  if (caller.narrowed) {
    throw new HttpError(
      403,
      'forbidden',
      "this token is narrowed with x-board-can: registering and running watchers is its principal's job",
    )
  }
}

/** The order-free form of a registration both ends hash: `[[id, tail], ...]` by ID. */
export function canonicalWatchers(watch: Record<string, { tail: string }>): string {
  const ids = Object.keys(watch).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(ids.map((id) => [id, watch[id]!.tail]))
}

export async function watchersHash(watch: Record<string, { tail: string }>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalWatchers(watch)))
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32)
}

/** A tail checked as a register checks it. Throws 400 bad_watcher naming the watcher. */
export function checkWatcher(id: string, tail: string): void {
  if (!WATCHER_ID.test(id)) {
    throw badWatcher(`watch ${id}: ids start with a letter and use up to 32 letters, numbers, and hyphens`)
  }
  try {
    parseTail(tail)
  } catch (error) {
    throw badWatcher(`watch ${id}: ${(error as Error).message}`)
  }
}

const wireId = (id: number) => `m${id}`
const rowId = (raw: string): number | null => {
  const m = /^m([1-9]\d{0,14})$/.exec(raw)
  return m ? Number(m[1]) : null
}

function newLease(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export class Watchers {
  /** Every registration's watchers, compiled. null: compile on next use. */
  private compiled: Compiled[] | null = null
  /** An actor.seen committed since the filters were resolved: handles may name more actors now. */
  private stale = false
  /** Pending matches per owner, counted once per wake and kept in step after. */
  private pending = new Map<string, number>()
  /** Owners whose queues gained a pullable match in the last write or ack. */
  private woken = new Set<string>()

  constructor(
    private sql: SqlStorage,
    private deps: WatchersDeps,
  ) {}

  // ---- registrations

  list(caller: Caller): { watchers: RegistrationView[] } {
    const rows = caller.access.everywhere('manage')
      ? this.sql.exec<RegistrationRow>('SELECT * FROM watcher_registrations ORDER BY owner').toArray()
      : this.sql
          .exec<RegistrationRow>('SELECT * FROM watcher_registrations WHERE owner = ?', caller.principal.id)
          .toArray()
    return { watchers: rows.map(view) }
  }

  /** POST /watchers, after the body parsed. Replaces the caller's registration. */
  async register(
    caller: Caller,
    body: {
      watch: Record<string, { tail: string }>
      sync?: unknown[]
      url?: string | null
      path?: string | null
    },
  ): Promise<RegistrationView> {
    if (body.path) {
      throw new HttpError(
        501,
        'no_wake_by_path',
        'this board wakes nothing: register no path, and pull your matches',
      )
    }
    if (body.url) {
      throw new HttpError(
        501,
        'no_wake_by_url',
        'this board wakes nothing: register no url, and pull your matches',
      )
    }
    ownWatchers(caller)
    if (!caller.access.anywhere('read')) {
      throw new HttpError(
        403,
        'forbidden',
        "this token can't read anywhere, so a watcher it registers would see nothing",
      )
    }
    if ((body.sync?.length ?? 0) > 0) {
      throw new HttpError(403, 'forbidden', 'this board runs no sync: register no sync entries')
    }
    const ids = Object.keys(body.watch)
    if (ids.length > WATCHERS_PER_REGISTRATION) {
      throw new HttpError(
        400,
        'too_many_watchers',
        `a registration holds at most ${WATCHERS_PER_REGISTRATION} watchers`,
      )
    }
    const watch: Record<string, { tail: string }> = {}
    for (const id of ids) {
      const tail = body.watch[id]!.tail
      checkWatcher(id, tail)
      watch[id] = { tail }
    }
    const hash = await watchersHash(watch)
    // Synchronous from here: the count and the replace see the same registrations.
    const owner = caller.principal.id
    let others = 0
    for (const row of this.sql
      .exec<{ n: number }>(
        'SELECT (SELECT count(*) FROM json_each(watch)) AS n FROM watcher_registrations WHERE owner <> ?',
        owner,
      )
      .toArray())
      others += row.n
    if (others + ids.length > WATCHERS_PER_BOARD) {
      throw new HttpError(
        400,
        'too_many_watchers',
        `this board holds at most ${WATCHERS_PER_BOARD} watchers, and ${others} are registered`,
      )
    }
    const json = JSON.stringify(watch)
    this.sql.exec(
      `INSERT INTO watcher_registrations (owner, watch, hash, can, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (owner) DO UPDATE SET watch = excluded.watch, hash = excluded.hash, can = excluded.can, at = excluded.at`,
      owner,
      json,
      hash,
      JSON.stringify(caller.access.toJSON()),
      Date.now(),
    )
    // A watcher no longer registered skips what it left behind.
    this.sql.exec(
      'DELETE FROM watcher_matches WHERE owner = ? AND watcher NOT IN (SELECT key FROM json_each(?))',
      owner,
      json,
    )
    this.pending.delete(owner)
    this.compiled = null
    return { owner, url: null, watch, sync: [], hash }
  }

  /** A principal's access changed (the Directory said so): match with what it may read now. */
  setAccess(owner: string, can: Can[]): void {
    const json = JSON.stringify(can)
    const row = this.sql
      .exec<{ can: string }>('SELECT can FROM watcher_registrations WHERE owner = ?', owner)
      .toArray()[0]
    if (!row || row.can === json) return
    this.sql.exec('UPDATE watcher_registrations SET can = ? WHERE owner = ?', json, owner)
    this.compiled = null
  }

  hasRegistration(owner: string): boolean {
    return this.sql.exec('SELECT 1 FROM watcher_registrations WHERE owner = ?', owner).toArray().length > 0
  }

  // ---- matching, inside the write transaction

  /** Matches what one write committed. Never throws: a watcher fault must not undo a write. */
  match(committed: Committed[]): void {
    let list: Compiled[]
    try {
      list = this.watchers()
    } catch (error) {
      console.error('watchers: compiling failed', error)
      return
    }
    if (list.length === 0) {
      if (committed.some((c) => c.type === 'actor.seen')) this.stale = true
      return
    }
    for (const c of committed) {
      if (c.type === 'actor.seen') {
        this.stale = true
        continue
      }
      if (c.messageId === null || c.threadId === null) continue
      try {
        if (this.stale) this.reresolve(list)
        const scheduled = c.type === 'message.posted' && c.payload.schedule !== undefined
        for (const w of list) {
          if (c.actor === w.actor && !scheduled) continue
          if (!matchEvent(w.resolved, w.all, w.access, c)) continue
          const pending = this.pendingOf(w.owner)
          if (pending >= PENDING_MAX) {
            console.error(`watchers: ${w.owner} has ${pending} matches waiting; dropped ${w.id} on ${c.seq}`)
            continue
          }
          // The first in its queue is its head, pullable at once. One behind a head waits for its
          // ack and wakes no one.
          const head =
            this.sql
              .exec(
                'SELECT 1 FROM watcher_matches WHERE owner = ? AND watcher = ? AND thread = ? LIMIT 1',
                w.owner,
                w.id,
                c.threadId,
              )
              .toArray().length === 0
          this.sql.exec(
            'INSERT INTO watcher_matches (owner, watcher, thread, seq, at, head) VALUES (?, ?, ?, ?, ?, ?)',
            w.owner,
            w.id,
            c.threadId,
            c.seq,
            c.at,
            head ? 1 : 0,
          )
          this.pending.set(w.owner, pending + 1)
          if (head) this.woken.add(w.owner)
        }
      } catch (error) {
        console.error(`watchers: matching ${c.seq} failed`, error)
      }
    }
  }

  /** Owners to nudge after a commit or an ack. Clears them. */
  takeWoken(): string[] {
    const out = [...this.woken]
    this.woken.clear()
    return out
  }

  private watchers(): Compiled[] {
    if (this.compiled) return this.compiled
    const out: Compiled[] = []
    for (const row of this.sql.exec<RegistrationRow>('SELECT * FROM watcher_registrations').toArray()) {
      const access = compileFrom(JSON.parse(row.can) as Can[])
      for (const [id, spec] of Object.entries(JSON.parse(row.watch) as Record<string, { tail: string }>)) {
        try {
          const { filter, all } = parseTail(spec.tail)
          out.push({
            owner: row.owner,
            id,
            actor: `${row.owner}+${id.toLowerCase()}`,
            filter,
            resolved: this.deps.resolve(filter, row.owner),
            all,
            access,
          })
        } catch (error) {
          console.error(`watchers: skipping ${row.owner}'s ${id}:`, (error as Error).message)
        }
      }
    }
    this.compiled = out
    this.stale = false
    return out
  }

  private reresolve(list: Compiled[]): void {
    for (const w of list) w.resolved = this.deps.resolve(w.filter, w.owner)
    this.stale = false
  }

  private pendingOf(owner: string): number {
    let n = this.pending.get(owner)
    if (n === undefined) {
      n = this.sql
        .exec<{ n: number }>('SELECT count(*) AS n FROM watcher_matches WHERE owner = ?', owner)
        .one().n
      this.pending.set(owner, n)
    }
    return n
  }

  private dropped(owner: string): void {
    const n = this.pending.get(owner)
    if (n !== undefined) this.pending.set(owner, Math.max(0, n - 1))
  }

  // ---- pulling and acking

  /**
   * Up to `limit` queue heads free now, oldest first. Only a queue's head (its oldest match, kept
   * flagged) may run, so a thread runs in order. Reads the heads index, never the rows behind.
   */
  private freeHeads(owner: string, now: number, limit: number): MatchRow[] {
    return this.sql
      .exec<MatchRow>(
        `SELECT * FROM watcher_matches
         WHERE owner = ?1 AND head = 1
           AND (lease_until IS NULL OR lease_until <= ?2) AND (retry_at IS NULL OR retry_at <= ?2)
         ORDER BY id LIMIT ?3`,
        owner,
        now,
        limit,
      )
      .toArray()
  }

  /** When the earliest held or waiting head frees up: its lease ends or its retry wait does. */
  private nextFree(owner: string, now: number): number | null {
    return this.sql
      .exec<{ next: number | null }>(
        `SELECT min(CASE WHEN lease_until > ?2 THEN lease_until ELSE retry_at END) AS next
         FROM watcher_matches WHERE owner = ?1 AND head = 1 AND (lease_until > ?2 OR retry_at > ?2)`,
        owner,
        now,
      )
      .one().next
  }

  /** Whether a pull would hand out something now: a parked pull asks again at once when so. */
  ready(owner: string, now: number): boolean {
    return this.freeHeads(owner, now, 1).length > 0
  }

  /**
   * GET /watchers/matches without the wait (the Worker holds that). `next`: when the earliest
   * held or waiting match frees up, for the Worker to ask again then.
   */
  pull(caller: Caller, limit: number, now: number): { matches: MatchView[]; next: number | null } {
    ownWatchers(caller)
    const owner = caller.principal.id
    if (!this.hasRegistration(owner)) {
      throw new HttpError(404, 'no_registration', 'this token has no watchers registered here')
    }
    this.setAccess(owner, caller.access.toJSON())
    const access = caller.access
    const matches: MatchView[] = []
    // A pass that drops a queue's head (failed, unreadable) frees the match behind it: look again.
    // What a pass leases is no longer free, so the next pass doesn't see it.
    for (let pass = 0; pass < 4 && matches.length < limit; pass++) {
      let dropped = false
      for (const row of this.freeHeads(owner, now, limit - matches.length)) {
        let attempts = row.attempts
        if (row.lease !== null) {
          attempts++
          if (attempts >= TRIES) {
            this.fail(row, `its lease ran out ${attempts} times`, now)
            dropped = true
            continue
          }
        }
        const c = this.deps.log.at(row.seq as Committed['seq'])
        if (!c || (c.channel !== null && !access.readable(c.channel))) {
          this.remove(row)
          dropped = true
          continue
        }
        const lease = newLease()
        this.sql.exec(
          'UPDATE watcher_matches SET lease = ?, lease_until = ?, attempts = ?, retry_at = NULL WHERE id = ?',
          lease,
          now + LEASE_MS,
          attempts,
          row.id,
        )
        matches.push({
          id: wireId(row.id),
          watcher: row.watcher,
          thread: String(row.thread),
          lease,
          attempt: attempts,
          event: this.deps.render(c),
        })
      }
      if (!dropped) break
    }
    return { matches, next: matches.length ? null : this.nextFree(owner, now) }
  }

  /** POST /watchers/matches/:id/ack. */
  ack(
    caller: Caller,
    raw: string,
    body: { lease: string; error?: string; skip?: boolean },
    now: number,
  ): void {
    ownWatchers(caller)
    const id = rowId(raw)
    const row =
      id === null
        ? undefined
        : this.sql
            .exec<MatchRow>(
              'SELECT * FROM watcher_matches WHERE id = ? AND owner = ?',
              id,
              caller.principal.id,
            )
            .toArray()[0]
    if (!row) throw noMatch(raw)
    if (row.lease !== body.lease) {
      throw new HttpError(409, 'stale_lease', 'that lease ran out, and the match was pulled again')
    }
    if (body.skip || body.error === undefined) {
      this.remove(row)
      return
    }
    const attempts = row.attempts + 1
    if (attempts >= TRIES) {
      this.fail(row, body.error, now)
      return
    }
    this.sql.exec(
      'UPDATE watcher_matches SET lease = NULL, lease_until = NULL, attempts = ?, retry_at = ? WHERE id = ?',
      attempts,
      now + retryDelay(attempts),
      row.id,
    )
  }

  /** Deletes a match. A head's queue gets its next match as head, which wakes the owner's pulls. */
  private remove(row: MatchRow): void {
    this.sql.exec('DELETE FROM watcher_matches WHERE id = ?', row.id)
    this.dropped(row.owner)
    if (row.head !== 1) return
    const next = this.sql
      .exec<{ id: number | null }>(
        'SELECT min(id) AS id FROM watcher_matches WHERE owner = ? AND watcher = ? AND thread = ?',
        row.owner,
        row.watcher,
        row.thread,
      )
      .one().id
    if (next === null) return
    this.sql.exec('UPDATE watcher_matches SET head = 1 WHERE id = ?', next)
    this.woken.add(row.owner)
  }

  /** Gives up on a match: `watch.failed`, kept in watcher_failures and logged. The thread goes on. */
  private fail(row: MatchRow, error: string, now: number): void {
    const why = (error || 'unknown error').slice(0, 500)
    console.error(`watchers: ${row.owner}'s ${row.watcher} gave up on m${row.id} after ${TRIES} tries:`, why)
    this.remove(row)
    this.sql.exec(
      'INSERT INTO watcher_failures (owner, watcher, match_id, thread, seq, error, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      row.owner,
      row.watcher,
      row.id,
      row.thread,
      row.seq,
      why,
      now,
    )
    this.sql.exec(
      `DELETE FROM watcher_failures WHERE owner = ?1 AND id NOT IN (
         SELECT id FROM watcher_failures WHERE owner = ?1 ORDER BY id DESC LIMIT ${FAILURES_KEPT})`,
      row.owner,
    )
  }
}

function view(row: RegistrationRow): RegistrationView {
  return {
    owner: row.owner,
    url: null,
    watch: JSON.parse(row.watch) as Record<string, { tail: string }>,
    sync: [],
    hash: row.hash,
  }
}
