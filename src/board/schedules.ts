/**
 * Scheduled messages. Owns table: schedules. Outside the log: only the messages they post land
 * on the board.
 *
 * One DO alarm serves schedules and task leases: after any change to either, the DO sets the
 * alarm to min(schedules.nextDue(), tasks.nextExpiry()).
 *
 * A send posts as the schedule's creator, with the access its principal has at that moment
 * (narrowed again by the x-board-can it was created under), under the board's own client ID
 * `board:s<id>:<n>`. The post and the schedule's bookkeeping are one write, so a send happens
 * once even if the alarm runs again.
 */

import { HttpError, type WireAttachment, type WireBlock, type WireBy } from '../protocol/wire'
import { type Can, compileFrom } from './access'
import type { Actor, Caller, Principal } from './auth'
import type { Identity, MentionOutcome } from './identity'
import type { Log, Seq } from './log'
import type { Messages } from './messages'
import type { Rules } from './rules'

export const YEAR_MS = 366 * 24 * 3600 * 1000
const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

export interface Timing {
  firstAt: number
  everyMs: number | null
  untilAt: number | null
  times: number | null
}

/** Pending schedules one principal may keep on a board. Each sends as it until it ends. */
export const MAX_PENDING_SCHEDULES = 100

const invalid = (message: string) => new HttpError(400, 'invalid_request', message)

/** `30s`, `30m`, `12h`, `1d`, `1.5h`, in ms. */
export function duration(value: string, what: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(value)
  if (!m) throw invalid(`${what}: durations look like 30s, 30m, 12h, or 1d`)
  return Math.round(Number(m[1]) * UNITS[m[2]!]!)
}

function instant(value: string, what: string): number {
  // An ISO time with an offset: 2026-11-19T12:00:00Z or +02:00.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw invalid(`${what}: an ISO time with an offset, like 2026-11-19T12:00:00Z`)
  }
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) throw invalid(`${what}: an ISO time with an offset, like 2026-11-19T12:00:00Z`)
  return ms
}

/** in | at | every (+ until | for | times). Contradictions and anything past a year out -> 400. */
export function parseTiming(
  input: { in?: string; at?: string; every?: string; until?: string; for?: string; times?: number },
  now: number,
): Timing {
  if (input.in === undefined && input.at === undefined && input.every === undefined) {
    throw invalid('say when: in, at, or every')
  }
  if (input.in !== undefined && input.at !== undefined) throw invalid('in and at contradict each other')
  const stops = [input.until, input.for, input.times].filter((v) => v !== undefined).length
  if (stops > 1) throw invalid('pick one stop: until, for, or times')
  if (stops > 0 && input.every === undefined) throw invalid('until, for, and times stop a repeat: add every')
  const everyMs = input.every === undefined ? null : duration(input.every, 'every')
  if (everyMs !== null && everyMs < 60_000) throw invalid('every: at least 1m')
  if (everyMs !== null && everyMs > YEAR_MS) throw invalid('every: at most a year')
  const firstAt =
    input.at !== undefined
      ? instant(input.at, 'at')
      : now + (input.in !== undefined ? duration(input.in, 'in') : everyMs!)
  if (firstAt < now - 60_000) throw invalid('at: in the past')
  const untilAt =
    input.until !== undefined
      ? instant(input.until, 'until')
      : input.for !== undefined
        ? firstAt + duration(input.for, 'for')
        : null
  if (untilAt !== null && untilAt < firstAt) throw invalid('the schedule stops before its first send')
  if (firstAt > now + YEAR_MS || (untilAt !== null && untilAt > now + YEAR_MS)) {
    throw invalid('a schedule reaches at most a year out: its first send and its stop')
  }
  if (input.times !== undefined && !(Number.isInteger(input.times) && input.times > 0)) {
    throw invalid('times: a whole number, at least 1')
  }
  return { firstAt, everyMs, untilAt, times: input.times ?? null }
}

/**
 * The send after send `n`, which was due at `at`: the next slot after now, so downtime skips
 * missed slots instead of replaying them. null when the schedule is done.
 */
export function nextSlot(t: Timing, n: number, at: number, now: number): number | null {
  if (t.everyMs === null) return null
  if (t.times !== null && n + 1 >= t.times) return null
  const next = at + t.everyMs * Math.max(1, Math.floor((now - at) / t.everyMs) + 1)
  return t.untilAt !== null && next > t.untilAt ? null : next
}

interface ScheduleRow {
  id: number
  creator_actor: string
  creator_principal: string
  creator_profile: string | null
  creator: string
  creator_scope: string
  creator_token: string | null
  blind: number
  channel: string
  re: number | null
  text: string
  labels: string
  attachments: string
  no_sync: number
  first_at: number
  every_ms: number | null
  until_at: number | null
  times: number | null
  n: number
  next_at: number | null
  last_id: number | null
  canceled: string | null
  canceled_by: string | null
  created_at: number
  [key: string]: SqlStorageValue
}

const iso = (ms: number) => new Date(ms).toISOString()
const SYSTEM: WireBy = { actor: 'board:schedule', principal: 'board:schedule', profile: null }

export class Schedules {
  constructor(
    private sql: SqlStorage,
    private deps: {
      readonly log: Log
      readonly messages: Messages
      readonly identity: Identity
      blocks(text: string): WireBlock[]
      /** Channel rules: a root a schedule will post is checked when it is scheduled. */
      readonly rules?: Rules
      files(sql: SqlStorage, caller: Caller, ids: string[], channel: string): WireAttachment[]
      principalNow(id: string): Promise<Principal | null>
      /** What a token's hash resolves to now: null once it's revoked or expired, or its principal disabled. */
      tokenNow?(hash: string): Promise<Principal | null>
      changed(): void
    },
  ) {}

  /**
   * POST /schedules. Checks what a post would (post there, label for labels, reserved labels,
   * blocks, files), settles mentions now, and stores the creator's actor and x-board-can narrowing,
   * and the hash of its token (never the token), so the schedule ends with that token.
   */
  create(
    caller: Caller,
    input: {
      channel?: string
      re?: Seq
      text: string
      labels: Record<string, string>
      noSync: boolean
      attachments: string[]
      timing: Timing
    },
  ): { schedule: object; mentions?: MentionOutcome[] } {
    const access = caller.access
    let channel: string
    let re: Seq | null = null
    if (input.re !== undefined) {
      const m = this.deps.messages.meta(this.sql, input.re)
      if (!m || !access.readable(m.channel)) {
        throw new HttpError(404, 'message_not_found', `message not found: #${input.re}`)
      }
      const root = this.deps.messages.meta(this.sql, m.threadId)
      if (!root || root.deleted)
        throw new HttpError(404, 'message_not_found', `message not found: #${input.re}`)
      channel = m.channel
      re = m.threadId
    } else {
      channel = input.channel!
    }
    if (!access.can('post', channel))
      throw new HttpError(403, 'forbidden', `posting in ${channel} needs post`)
    this.deps.messages.checkNewLabels(input.labels)
    if (Object.keys(input.labels).length && !access.can('label', channel)) {
      throw new HttpError(403, 'forbidden', `labeling in ${channel} needs label`)
    }
    const files = input.attachments.length
      ? this.deps.files(this.sql, caller, input.attachments, channel)
      : []
    if (input.text.length > 10_000) {
      throw new HttpError(
        400,
        'text_too_long',
        `text is ${input.text.length} characters; a message holds 10000`,
      )
    }
    if (input.text.trim().length === 0 && files.length === 0)
      throw invalid('text: empty, with no attachments')
    const settled = this.deps.identity.settle(this.sql, caller, input.text, re)
    const blocks = this.deps.blocks(settled.text)
    if (re === null) this.deps.rules?.checkRoot(this.sql, channel, 'post', blocks)
    const pending = this.sql
      .exec<{ n: number }>(
        'SELECT count(*) AS n FROM schedules WHERE creator_principal = ? AND next_at IS NOT NULL AND canceled IS NULL',
        caller.principal.id,
      )
      .one().n
    if (pending >= MAX_PENDING_SCHEDULES) {
      throw invalid(
        `a token's principal keeps at most ${MAX_PENDING_SCHEDULES} pending schedules on a board: cancel one first`,
      )
    }
    const t = input.timing
    const now = Date.now()
    const id = this.sql
      .exec<{ id: number }>(
        `INSERT INTO schedules (creator_actor, creator_principal, creator_profile, creator, creator_scope, creator_token,
           blind, channel, re, text, labels, attachments, no_sync, first_at, every_ms, until_at, times, n, next_at,
           created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?) RETURNING id`,
        caller.actor.id,
        caller.principal.id,
        caller.actor.profile,
        JSON.stringify(caller.actor),
        JSON.stringify(caller.access.toJSON().slice(1)),
        caller.token,
        access.readable(channel) ? 0 : 1,
        channel,
        re,
        settled.text,
        JSON.stringify(input.labels),
        JSON.stringify(files),
        input.noSync ? 1 : 0,
        t.firstAt,
        t.everyMs,
        t.untilAt,
        t.times,
        t.firstAt,
        now,
      )
      .one().id
    this.deps.changed()
    return {
      schedule: this.view(this.rowOf(id)!),
      ...(settled.outcomes ? { mentions: settled.outcomes } : {}),
    }
  }

  private rowOf(id: number): ScheduleRow | null {
    return this.sql.exec<ScheduleRow>('SELECT * FROM schedules WHERE id = ?', id).toArray()[0] ?? null
  }

  /** Its creator as far as seeing and canceling go: wrote it as this actor (or as its principal), may post there now. */
  private createdBy(row: ScheduleRow, caller: Caller): boolean {
    const wrote =
      row.creator_principal === caller.principal.id &&
      (!caller.asProfile || row.creator_actor === caller.actor.id)
    return (
      wrote &&
      caller.access.can('post', row.channel) &&
      (row.blind === 1 || caller.access.readable(row.channel))
    )
  }

  private visible(row: ScheduleRow, caller: Caller): boolean {
    return caller.access.readable(row.channel) || this.createdBy(row, caller)
  }

  view(row: ScheduleRow): object {
    const creator = JSON.parse(row.creator) as Actor
    const author = this.deps.identity.author(creator.id)
    const by: WireBy = { actor: creator.id, principal: creator.principal, profile: creator.profile }
    return {
      id: `s${row.id}`,
      channel: row.channel,
      re: row.re === null ? null : String(row.re),
      text: row.text,
      labels: JSON.parse(row.labels),
      noSync: row.no_sync === 1,
      attachments: JSON.parse(row.attachments),
      first: iso(row.first_at),
      every: row.every_ms,
      until: row.until_at === null ? null : iso(row.until_at),
      times: row.times,
      sent: row.n,
      next: row.next_at === null ? null : iso(row.next_at),
      last: row.last_id === null ? null : String(row.last_id),
      state: row.canceled !== null ? 'canceled' : row.next_at === null ? 'done' : 'pending',
      canceled:
        row.canceled === null ? null : { by: JSON.parse(row.canceled_by ?? 'null'), reason: row.canceled },
      by,
      author: {
        kind: author.kind === 'person' && creator.profile ? 'agent' : author.kind,
        handle: author.handle === creator.id ? creator.handle : author.handle,
        name: author.handle === creator.id ? creator.name : author.name,
        avatar: author.handle === creator.id ? creator.avatar : author.avatar,
        ...(creator.via ? { via: creator.via } : {}),
      },
      createdAt: iso(row.created_at),
    }
  }

  /** GET /schedules?re&channel&by&all. Pending ones unless `all`; those the caller may see. */
  list(
    caller: Caller,
    q: { re?: Seq; channel?: string; by?: string[]; all: boolean },
  ): { schedules: object[] } {
    const where: string[] = []
    const params: (string | number)[] = []
    if (!q.all) where.push('next_at IS NOT NULL AND canceled IS NULL')
    if (q.re !== undefined) {
      const root = this.deps.messages.meta(this.sql, q.re)?.threadId ?? q.re
      where.push('re = ?')
      params.push(root)
    }
    if (q.channel !== undefined) {
      where.push('channel = ?')
      params.push(q.channel)
    }
    if (q.by !== undefined) {
      where.push(q.by.length ? `creator_actor IN (${q.by.map(() => '?').join(',')})` : '0')
      params.push(...q.by)
    }
    const rows = this.sql
      .exec<ScheduleRow>(
        `SELECT * FROM schedules ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`,
        ...params,
      )
      .toArray()
    return { schedules: rows.filter((r) => this.visible(r, caller)).map((r) => this.view(r)) }
  }

  /** The pending schedules that reply in thread `root`, for GET /messages/:id. */
  forThread(caller: Caller, root: Seq): object[] {
    return this.list(caller, { re: root, all: false }).schedules
  }

  /** POST /schedules/:id/cancel. Its creator, or manage in its channel. 's12' or '12'. */
  cancel(caller: Caller, raw: string): { schedule: object; canceled: boolean } {
    const m = /^s?([1-9]\d{0,15})$/.exec(raw)
    const missing = () => new HttpError(404, 'schedule_not_found', `schedule not found: ${raw}`)
    const row = m ? this.rowOf(Number(m[1])) : null
    if (!row || !this.visible(row, caller)) throw missing()
    if (!this.createdBy(row, caller) && !caller.access.can('manage', row.channel)) {
      throw new HttpError(
        403,
        'forbidden',
        `only its creator, or manage in ${row.channel}, cancels s${row.id}`,
      )
    }
    const pending = row.next_at !== null && row.canceled === null
    if (pending)
      this.end(row.id, 'canceled', {
        actor: caller.actor.id,
        principal: caller.principal.id,
        profile: caller.actor.profile,
      })
    this.deps.changed()
    return { schedule: this.view(this.rowOf(row.id)!), canceled: pending }
  }

  private end(id: number, reason: string, by: WireBy): void {
    this.sql.exec(
      'UPDATE schedules SET next_at = NULL, canceled = ?, canceled_by = ? WHERE id = ?',
      reason,
      JSON.stringify(by),
      id,
    )
  }

  /** A token was revoked: every pending schedule it made ends. */
  endForToken(hash: string): void {
    const pending = this.sql
      .exec<{ id: number }>(
        'SELECT id FROM schedules WHERE creator_token = ? AND next_at IS NOT NULL AND canceled IS NULL',
        hash,
      )
      .toArray()
    for (const { id } of pending) this.end(id, 'revoked', SYSTEM)
    if (pending.length) this.deps.changed()
  }

  /**
   * The alarm. Each due schedule posts as its creator with the access its principal has now. A
   * creator who can no longer post there, a principal that's gone, a token that made it and no
   * longer resolves (revoked or expired), or a thread that was deleted ends the schedule instead.
   */
  async fire(now: number): Promise<void> {
    const due = this.sql
      .exec<ScheduleRow>(
        'SELECT * FROM schedules WHERE next_at IS NOT NULL AND next_at <= ? AND canceled IS NULL ORDER BY next_at, id',
        now,
      )
      .toArray()
    const principals = new Map<string, Principal | null>()
    const tokens = new Map<string, boolean>()
    for (const row of due) {
      if (!principals.has(row.creator_principal)) {
        principals.set(row.creator_principal, await this.deps.principalNow(row.creator_principal))
      }
      const token = row.creator_token
      if (token !== null && this.deps.tokenNow && !tokens.has(token)) {
        tokens.set(token, (await this.deps.tokenNow(token)) !== null)
      }
    }
    for (const row of due) {
      const tokenGone = row.creator_token !== null && tokens.get(row.creator_token) === false
      try {
        this.send(row, tokenGone ? null : (principals.get(row.creator_principal) ?? null), now)
      } catch (error) {
        console.error(`schedule s${row.id} failed to send`, error)
        this.end(row.id, 'failed', SYSTEM)
      }
    }
  }

  private send(stale: ScheduleRow, principal: Principal | null, now: number): void {
    const row = this.rowOf(stale.id)
    if (!row || row.next_at === null || row.canceled !== null || row.next_at > now) return
    if (row.re !== null) {
      const root = this.deps.messages.meta(this.sql, row.re)
      if (!root || root.deleted) {
        this.end(row.id, 'thread_deleted', SYSTEM)
        return
      }
    }
    if (!principal) {
      this.end(row.id, 'revoked', SYSTEM)
      return
    }
    const actor = JSON.parse(row.creator) as Actor
    const scope = JSON.parse(row.creator_scope) as Can[]
    const caller: Caller = {
      principal,
      actor,
      access: compileFrom([principal.can ?? 'all', ...scope]),
      narrowed: scope.length > 0,
      asProfile: actor.profile !== null,
      credential: `schedule:s${row.id}`,
      token: null,
    }
    const labels = JSON.parse(row.labels) as Record<string, string>
    const reachable =
      caller.access.can('post', row.channel) &&
      (row.re === null || caller.access.readable(row.channel)) &&
      (Object.keys(labels).length === 0 || caller.access.can('label', row.channel))
    if (!reachable) {
      this.end(row.id, 'revoked', SYSTEM)
      return
    }
    const timing: Timing = {
      firstAt: row.first_at,
      everyMs: row.every_ms,
      untilAt: row.until_at,
      times: row.times,
    }
    const n = row.n
    const files = (JSON.parse(row.attachments) as WireAttachment[]).map((f) => f.id)
    const common = {
      text: row.text,
      labels,
      attachments: files,
      noSync: row.no_sync === 1,
      clientId: `board:s${row.id}:${n}`,
      internalId: true as const,
      schedule: { id: row.id, n },
    }
    try {
      this.deps.log.write((tx) => {
        const posted = this.deps.messages.postIn(
          tx,
          caller,
          row.re === null
            ? { kind: 'root', channel: row.channel, ...common }
            : { kind: 'reply', re: row.re as Seq, ...common },
        )
        const next = nextSlot(timing, n, row.next_at!, now)
        tx.sql.exec(
          'UPDATE schedules SET n = ?, last_id = ?, next_at = ? WHERE id = ?',
          n + 1,
          posted.id,
          next,
          row.id,
        )
      })
    } catch (error) {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
        this.end(row.id, 'revoked', SYSTEM)
        return
      }
      throw error
    }
  }

  /** The earliest pending send, for the alarm. */
  nextDue(): number | null {
    return this.sql
      .exec<{ at: number | null }>(
        'SELECT min(next_at) AS at FROM schedules WHERE next_at IS NOT NULL AND canceled IS NULL',
      )
      .one().at
  }
}
