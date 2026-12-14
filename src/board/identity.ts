/**
 * Actors and mentions. Owns table: actors.
 *
 * An actor row appears with its first write (actor.seen, bookkeeping) and changes when its
 * display details do (a new profile avatar). Handles come only from the Directory's principal
 * record and the profile header, never from a body.
 */

import type { WireActor, WireAuthor } from '../protocol/wire'
import type { SqlFragment } from './access'
import type { Actor, ActorId, Caller } from './auth'
import type { Draft, Reducer, Seq, Tx } from './log'
import { mentionTargets, typedHandles } from './markdown'

/** How each `@handle` in the text was settled, for the answer's `mentions`. */
export interface MentionOutcome {
  written: string
  actor: { id: string; handle: string; name: string } | null
  candidates: { id: string; handle: string; name: string }[]
}

interface ActorRow {
  id: string
  principal: string
  profile: string | null
  kind: string
  handle: string
  name: string
  avatar: string | null
  via: string | null
  [key: string]: SqlStorageValue
}

export const MAX_TEXT = 10_000

export class Identity implements Reducer {
  /** Rendered actors by id; dropped whenever an actor.seen lands. */
  private cache = new Map<string, WireActor>()

  constructor(private sql: SqlStorage) {}

  /** An actor.seen draft when this actor is new or its kind/handle/name/avatar changed, else null. */
  seen(tx: Tx, actor: Actor): Draft | null {
    const row = tx.sql.exec<ActorRow>('SELECT * FROM actors WHERE id = ?', actor.id).toArray()[0]
    if (
      row &&
      row.kind === actor.kind &&
      row.handle === actor.handle &&
      row.name === actor.name &&
      row.avatar === actor.avatar
    ) {
      return null
    }
    return {
      type: 'actor.seen',
      messageId: null,
      actor: actor.id,
      payload: {
        actor: actor.id,
        kind: actor.kind,
        handle: actor.handle,
        name: actor.name,
        avatar: actor.avatar,
        verified: true,
      },
      bookkeeping: true,
    }
  }

  /**
   * Settle `@handle`s in text (outside code) to `@[actor-id]`. A handle settles when exactly one
   * actor the caller can see has it in full. Of several: the one who wrote in `thread`, if exactly
   * one did. A handle with no `/` also lists as candidates those who have it under a name
   * (`@claude` -> ada/claude, bob/claude). `@[…]` already in the text is kept as is.
   */
  settle(
    sql: SqlStorage,
    caller: Caller,
    text: string,
    thread: Seq | null,
  ): { text: string; mentions: ActorId[]; outcomes: MentionOutcome[] | undefined } {
    const typed = typedHandles(text)
    if (typed.length === 0) return { text, mentions: mentionTargets(text) as ActorId[], outcomes: undefined }
    const visible = this.visibleSql(caller)
    const outcomes = new Map<string, MentionOutcome>()
    const brief = (r: ActorRow) => ({ id: r.id, handle: r.handle, name: r.name })
    for (const { handle } of typed) {
      const key = handle.toLowerCase()
      if (outcomes.has(key)) continue
      const full = sql
        .exec<ActorRow>(
          `SELECT * FROM actors a WHERE a.handle = ? COLLATE NOCASE AND ${visible.sql} ORDER BY a.id`,
          handle,
          ...visible.params,
        )
        .toArray()
      let actor: ActorRow | null = full.length === 1 ? full[0]! : null
      let candidates: ActorRow[] = full.length > 1 ? full : []
      if (full.length > 1 && thread !== null) {
        const wrote = full.filter(
          (r) =>
            sql
              .exec('SELECT 1 FROM messages WHERE thread_id = ? AND author = ? LIMIT 1', thread, r.id)
              .toArray().length > 0,
        )
        if (wrote.length === 1) {
          actor = wrote[0]!
          candidates = []
        }
      }
      if (full.length === 0 && !handle.includes('/')) {
        candidates = sql
          .exec<ActorRow>(
            `SELECT * FROM actors a WHERE a.handle LIKE ? ESCAPE '\\' COLLATE NOCASE AND ${visible.sql} ORDER BY a.handle`,
            `%/${key.replace(/[\\%_]/g, (c) => `\\${c}`)}`,
            ...visible.params,
          )
          .toArray()
      }
      outcomes.set(key, {
        written: `@${handle}`,
        actor: actor ? brief(actor) : null,
        candidates: candidates.map(brief),
      })
    }
    let settled = ''
    let last = 0
    for (const { index, handle } of typed) {
      const outcome = outcomes.get(handle.toLowerCase())!
      settled += text.slice(last, index)
      settled += outcome.actor ? `@[${outcome.actor.id}]` : `@${handle}`
      last = index + 1 + handle.length
    }
    settled += text.slice(last)
    // A mention never takes a message past what it holds: then the text stays as typed.
    const final = settled.length > MAX_TEXT ? text : settled
    return { text: final, mentions: mentionTargets(final) as ActorId[], outcomes: [...outcomes.values()] }
  }

  /**
   * Actors this caller may see, as a predicate on `actors a`: everyone for a caller that reads
   * every channel; otherwise itself and the authors, reactors and mentioned of readable messages.
   */
  visibleSql(caller: Caller): SqlFragment {
    if (caller.access.everywhere('read')) return { sql: '1', params: [] }
    const r1 = caller.access.sqlReadable('m.channel')
    const r2 = caller.access.sqlReadable('m.channel')
    const r3 = caller.access.sqlReadable('m.channel')
    return {
      sql: `(a.id = ? OR a.principal = ?
        OR EXISTS (SELECT 1 FROM messages m WHERE m.author = a.id AND ${r1.sql})
        OR EXISTS (SELECT 1 FROM reactions r JOIN messages m ON m.id = r.message_id WHERE r.actor = a.id AND ${r2.sql})
        OR EXISTS (SELECT 1 FROM mentions x JOIN messages m ON m.id = x.message_id WHERE x.actor = a.id AND ${r3.sql}))`,
      params: [caller.actor.id, caller.principal.id, ...r1.params, ...r2.params, ...r3.params],
    }
  }

  /**
   * IDs a `by`/`mentions` value names: an actor ID or a handle (case-insensitive), and for a
   * principal, its profiles too.
   */
  resolveHandle(value: string): ActorId[] {
    const rows = this.sql
      .exec<{ id: string; principal: string; profile: string | null }>(
        'SELECT id, principal, profile FROM actors WHERE id = ? OR handle = ? COLLATE NOCASE',
        value,
        value,
      )
      .toArray()
    const out = new Set<string>()
    for (const row of rows) {
      out.add(row.id)
      if (row.profile === null) {
        for (const p of this.sql
          .exec<{ id: string }>('SELECT id FROM actors WHERE principal = ?', row.principal)
          .toArray())
          out.add(p.id)
      }
    }
    // No actor has it: it matches as written, which no stored author or mention is.
    if (out.size === 0) out.add(value)
    return [...out] as ActorId[]
  }

  wire(id: string): WireActor {
    const hit = this.cache.get(id)
    if (hit) return hit
    const row = this.sql.exec<ActorRow>('SELECT * FROM actors WHERE id = ?', id).toArray()[0]
    const actor: WireActor = row
      ? {
          id: row.id,
          kind: row.kind as WireActor['kind'],
          handle: row.handle,
          name: row.name,
          avatar: row.avatar,
          verified: true,
          ...(row.via ? { via: JSON.parse(row.via) } : {}),
        }
      : { id, kind: 'person', handle: id, name: id, avatar: null, verified: true }
    this.cache.set(id, actor)
    return actor
  }

  /** A message's `author`: the actor without its id, in the reference's key order. */
  author(id: string): WireAuthor {
    const { id: _, via, verified, ...rest } = this.wire(id)
    return { ...rest, ...(via ? { via } : {}), verified }
  }

  /** GET /actors: visible actors sorted by handle. */
  list(caller: Caller, head: Seq): { actors: WireActor[]; cursor: string } {
    const visible = this.visibleSql(caller)
    const ids = this.sql
      .exec<{ id: string }>(
        `SELECT a.id FROM actors a WHERE ${visible.sql} ORDER BY a.handle, a.id`,
        ...visible.params,
      )
      .toArray()
    return { actors: ids.map((r) => this.wire(r.id)), cursor: String(head) }
  }

  /** actor.seen -> upsert actors. */
  apply(tx: Tx, seq: Seq, _at: number, draft: Draft): void {
    if (draft.type !== 'actor.seen') return
    const p = draft.payload as {
      actor: string
      kind: string
      handle: string
      name: string
      avatar: string | null
    }
    const plus = p.actor.indexOf('+')
    const principal = plus === -1 ? p.actor : p.actor.slice(0, plus)
    const profile = plus === -1 ? null : p.actor.slice(plus + 1)
    const via = profile ? JSON.stringify({ name: p.handle.split('/')[0], environment: null }) : null
    tx.sql.exec(
      `INSERT INTO actors (id, principal, profile, kind, handle, name, avatar, via, first_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, handle = excluded.handle, name = excluded.name,
         avatar = excluded.avatar, via = excluded.via`,
      p.actor,
      principal,
      profile,
      p.kind,
      p.handle,
      p.name,
      p.avatar,
      via,
      seq,
    )
    this.cache.delete(p.actor)
  }
}
