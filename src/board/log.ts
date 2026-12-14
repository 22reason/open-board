/**
 * The board's log and its single write path.
 *
 * Every change to the board's messages, threads, labels, reactions, actors, and tasks is an
 * event. `write(fn)` runs `fn` inside one synchronous SQLite transaction
 * (ctx.storage.transactionSync). Inside, commands read projections, check preconditions,
 * and `tx.append()` events. Each append assigns the next seq, runs every module's reducer
 * for that event (updating projections), and stores the event with a snapshot of its
 * message as it is after the event, plus the filter facets of that message before and after.
 * If `fn` throws, nothing happened. After commit, the committed events go to the Feed in the
 * same turn.
 *
 * Why this gives the protocol's guarantees for free:
 *   - the DO is single-threaded and the SQL API is synchronous: no await inside `write`, so no
 *     interleaving. "Of three racing, one lands" (after, revision, label if, claims) is just
 *     check-then-append in one transaction.
 *   - one ordered log per board: seq is the cursor, the message ID, and `version`'s clock.
 *   - an idempotent retry reads the projection (client_id) before appending anything.
 *
 * Reducers read only what the event row keeps (type, message id, actor, payload, private), so
 * `replay()` rebuilds every projection from the log alone.
 */

import { HttpError } from '../protocol/wire'
import type { ActorId } from './auth'
import type { MessageView } from './messages'

export type Seq = number & { readonly __seq: unique symbol }

export type EventType =
  | 'channel.created'
  | 'actor.seen'
  | 'message.posted'
  | 'message.edited'
  | 'message.deleted'
  | 'reaction.added'
  | 'reaction.removed'
  | 'labels.changed'
  | 'task.created'
  | 'task.assigned'
  | 'task.needs_changed'
  | 'task.ready'
  | 'task.claimed'
  | 'task.renewed'
  | 'task.released'
  | 'task.expired'
  | 'task.completed'
  | 'task.failed'
  | 'task.blocked'
  | 'task.unblocked'
  | 'task.canceled'
  | 'task.reopened'

/** What a command appends. `messageId` is null for channel.created, actor.seen, and message.posted (the log assigns it). */
export interface Draft {
  type: EventType
  messageId: Seq | null
  actor: ActorId | null
  /** Wire payload, minus `thread` (the log adds it). Message IDs as strings. */
  payload: Record<string, unknown>
  /** Never shown: { clientId } on posts, { blind }, claim token hashes. */
  private?: Record<string, unknown>
  bookkeeping?: boolean
}

/**
 * A message's state as filters see it, kept on each event for before/after matching.
 * Labels: the message's own and its thread root's (null for a root), since a label filter
 * matches either.
 */
export interface Facet {
  author: ActorId
  mentions: ActorId[]
  labels: Record<string, string>
  rootLabels: Record<string, string> | null
  text: string // lowercased
  deleted: boolean
}

/** An appended event with what the Feed needs to match and render it without re-reading. */
export interface Committed {
  seq: Seq
  type: EventType
  at: number
  messageId: Seq | null
  threadId: Seq | null
  channel: string | null
  author: ActorId | null
  actor: ActorId | null
  payload: Record<string, unknown>
  bookkeeping: boolean
  clientId: string | null
  /** The message right after the event; null for events without one. */
  view: MessageView | null
  before: Facet | null
  after: Facet | null
}

export interface Tx {
  readonly sql: SqlStorage
  readonly now: number
  /** Append one event: seq = head + 1, apply reducers, snapshot, insert. Returns its seq. */
  append(draft: Draft): Seq
}

/** Each module that owns projection tables exports one. Must be deterministic: replay calls it too. */
export interface Reducer {
  apply(tx: Tx, seq: Seq, at: number, draft: Draft): void
}

export interface Snapshotter {
  /** One message as it is now, from projections; null when there's none. */
  view(sql: SqlStorage, id: Seq): MessageView | null
  facet(sql: SqlStorage, view: MessageView): Facet
}

interface EventRow {
  seq: number
  type: string
  at: number
  message_id: number | null
  thread_id: number | null
  channel: string | null
  author: string | null
  actor: string | null
  payload: string
  private: string | null
  message: string | null
  bookkeeping: number
  facets: string | null
  [key: string]: SqlStorageValue
}

const PROJECTIONS = [
  'messages',
  'message_texts',
  'labels',
  'reactions',
  'mentions',
  'message_files',
  'threads',
  'channels',
  'actors',
  'tasks',
  'task_needs',
]

export class Log {
  private headSeq: Seq | null = null
  private publish: (committed: Committed[]) => void = () => {}
  private committing: (committed: Committed[]) => void = () => {}

  constructor(
    private storage: DurableObjectStorage,
    private reducers: Reducer[],
    private snap: Snapshotter,
  ) {}

  /** The Feed subscribes after construction (it needs the log to catch sockets up). */
  onCommit(publish: (committed: Committed[]) => void): void {
    this.publish = publish
  }

  /**
   * Called inside the write transaction, after `fn`, with everything it appended: what it writes
   * commits with the events or not at all. Watchers match here.
   */
  onCommitting(hook: (committed: Committed[]) => void): void {
    this.committing = hook
  }

  /** The latest seq. Cached in memory; read once from `SELECT max(seq)` after a cold start. */
  head(): Seq {
    if (this.headSeq === null) {
      const row = this.storage.sql.exec<{ h: number | null }>('SELECT max(seq) AS h FROM events').one()
      this.headSeq = (row.h ?? 0) as Seq
    }
    return this.headSeq
  }

  write<T>(fn: (tx: Tx) => T): T {
    const committed: Committed[] = []
    const startHead = this.head()
    const sql = this.storage.sql
    let result: T
    try {
      result = this.storage.transactionSync(() => {
        const tx: Tx = {
          sql,
          now: Date.now(),
          append: (draft) => {
            const c = this.appendOne(tx, draft)
            committed.push(c)
            return c.seq
          },
        }
        const out = fn(tx)
        if (committed.length) this.committing(committed)
        return out
      })
    } catch (error) {
      this.headSeq = startHead
      throw error
    }
    if (committed.length) this.publish(committed)
    return result
  }

  private appendOne(tx: Tx, d: Draft): Committed {
    const sql = tx.sql
    const seq = (this.head() + 1) as Seq
    const messageId = d.type === 'message.posted' ? seq : d.messageId
    const beforeView =
      messageId !== null && d.type !== 'message.posted' ? this.snap.view(sql, messageId) : null
    const before = beforeView ? this.snap.facet(sql, beforeView) : null
    for (const r of this.reducers) r.apply(tx, seq, tx.now, d)
    this.headSeq = seq
    const view = messageId !== null ? this.snap.view(sql, messageId) : null
    if (messageId !== null && !view) throw new Error(`${d.type} for a message that isn't there: ${messageId}`)
    const after = view ? this.snap.facet(sql, view) : null
    const payload = view ? { ...d.payload, thread: String(view.threadId) } : d.payload
    const bookkeeping = d.bookkeeping ?? false
    sql.exec(
      `INSERT INTO events (seq, type, at, message_id, thread_id, channel, author, actor, payload, private, message, bookkeeping, facets)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      seq,
      d.type,
      tx.now,
      messageId,
      view?.threadId ?? null,
      view?.channel ?? (typeof d.payload.channel === 'string' ? d.payload.channel : null),
      view?.author ?? null,
      d.actor,
      JSON.stringify(payload),
      d.private ? JSON.stringify(d.private) : null,
      view ? JSON.stringify(view) : null,
      bookkeeping ? 1 : 0,
      view ? JSON.stringify({ before, after }) : null,
    )
    return {
      seq,
      type: d.type,
      at: tx.now,
      messageId,
      threadId: view?.threadId ?? null,
      channel: view?.channel ?? (typeof d.payload.channel === 'string' ? d.payload.channel : null),
      author: view?.author ?? null,
      actor: d.actor,
      payload,
      bookkeeping,
      clientId: typeof d.private?.clientId === 'string' ? d.private.clientId : null,
      view,
      before,
      after,
    }
  }

  /**
   * Events after `after` for GET /events (no wait) and a live socket's backlog.
   * Scans at most `scan` rows (200 for the protocol), returns the matches and `cursor`, the
   * last seq examined, so passing it back never rescans. Matching runs on the facets each
   * event row keeps, so a filtered read sees a message leave its view, as live does.
   */
  read(after: Seq, match: (c: Committed) => boolean, scan: number): { events: Committed[]; cursor: Seq } {
    const rows = this.storage.sql
      .exec<EventRow>('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?', after, scan)
      .toArray()
    const events: Committed[] = []
    for (const row of rows) {
      const c = fromRow(row)
      if (match(c)) events.push(c)
    }
    const cursor = (rows.length ? rows[rows.length - 1]!.seq : after) as Seq
    return { events, cursor }
  }

  /**
   * `last=N`: the newest N matching events, oldest first, scanning back at most `scan` rows.
   * The caller renders each with its message as it is now.
   */
  latest(n: number, match: (c: Committed) => boolean, scan = 5000): { events: Committed[]; cursor: Seq } {
    const head = this.head()
    const found: Committed[] = []
    let below = head + 1
    let scanned = 0
    while (found.length < n && scanned < scan && below > 1) {
      const rows = this.storage.sql
        .exec<EventRow>('SELECT * FROM events WHERE seq < ? ORDER BY seq DESC LIMIT 200', below)
        .toArray()
      if (!rows.length) break
      for (const row of rows) {
        const c = fromRow(row)
        if (match(c)) found.push(c)
        if (found.length >= n) break
      }
      scanned += rows.length
      below = rows[rows.length - 1]!.seq
    }
    return { events: found.reverse(), cursor: head }
  }

  /** One event by its seq: a primary key lookup. */
  at(seq: Seq): Committed | null {
    const row = this.storage.sql.exec<EventRow>('SELECT * FROM events WHERE seq = ?', seq).toArray()[0]
    return row ? fromRow(row) : null
  }

  /** The newest event about `messageId` at or before `seq`: its snapshot is the message then. */
  snapshotAt(messageId: Seq, seq: Seq): MessageView | null {
    const row = this.storage.sql
      .exec<{ message: string | null }>(
        'SELECT message FROM events WHERE message_id = ? AND seq <= ? ORDER BY seq DESC LIMIT 1',
        messageId,
        seq,
      )
      .toArray()[0]
    return row?.message ? (JSON.parse(row.message) as MessageView) : null
  }

  /** Rebuild every projection from the log. For migrations and a repair command; never on a hot path. */
  replay(): void {
    const sql = this.storage.sql
    this.storage.transactionSync(() => {
      for (const t of PROJECTIONS) sql.exec(`DELETE FROM ${t}`)
      const rows = sql.exec<EventRow>('SELECT * FROM events ORDER BY seq').toArray()
      for (const row of rows) {
        const payload = JSON.parse(row.payload) as Record<string, unknown>
        const draft: Draft = {
          type: row.type as EventType,
          messageId: row.type === 'message.posted' ? null : (row.message_id as Seq | null),
          actor: row.actor as ActorId | null,
          payload,
          private: row.private ? JSON.parse(row.private) : undefined,
          bookkeeping: row.bookkeeping === 1,
        }
        const tx: Tx = {
          sql,
          now: row.at,
          append: () => {
            throw new Error('replay appends nothing')
          },
        }
        for (const r of this.reducers) r.apply(tx, row.seq as Seq, row.at, draft)
      }
    })
  }
}

function fromRow(row: EventRow): Committed {
  const facets = row.facets ? (JSON.parse(row.facets) as { before: Facet | null; after: Facet | null }) : null
  const priv = row.private ? (JSON.parse(row.private) as Record<string, unknown>) : null
  return {
    seq: row.seq as Seq,
    type: row.type as EventType,
    at: row.at,
    messageId: row.message_id as Seq | null,
    threadId: row.thread_id as Seq | null,
    channel: row.channel,
    author: row.author as ActorId | null,
    actor: row.actor as ActorId | null,
    payload: JSON.parse(row.payload),
    bookkeeping: row.bookkeeping === 1,
    clientId: typeof priv?.clientId === 'string' ? priv.clientId : null,
    view: row.message ? (JSON.parse(row.message) as MessageView) : null,
    before: facets?.before ?? null,
    after: facets?.after ?? null,
  }
}

/** Parse a cursor or message ID from the wire: decimal, <= head. Else 400 invalid_cursor. */
export function parseCursor(value: string, head: Seq, what = 'after'): Seq {
  if (!/^\d{1,15}$/.test(value)) {
    throw new HttpError(
      400,
      'invalid_cursor',
      `${what}: ${JSON.stringify(value)} isn't a cursor or a message ID here`,
    )
  }
  const n = Number(value)
  if (n > head) {
    throw new HttpError(400, 'invalid_cursor', `${what}: ${value} is past the end of this board (${head})`)
  }
  return n as Seq
}

/** A message ID from a path: anything that can't be one names nothing. */
export function parseMessageId(value: string): Seq | null {
  return /^[1-9]\d{0,14}$/.test(value) ? (Number(value) as Seq) : null
}
