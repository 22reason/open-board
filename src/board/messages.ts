/**
 * Messages, threads, channels, labels, reactions: everything about what was said.
 * Owns tables: messages, message_texts, labels, reactions, mentions, message_files, threads,
 * channels.
 *
 * Commands validate, settle text (mentions, blocks), check preconditions, and append events,
 * all inside one `log.write`. The reducer is the only code that changes the tables above.
 * Reads render wire JSON straight from projections.
 *
 * Who-may-do-what lives here too, next to the data it guards: 404 for what the caller can't
 * read, 403 for a refused write it can read, edits and deletes only by the author (a profile:
 * only its own; the principal as itself: its own and all its profiles').
 */

import {
  HttpError,
  type WireAttachment,
  type WireBlock,
  type WireMessage,
  type WireTask,
  type WireThreadSummary,
} from '../protocol/wire'
import type { ActorId, Caller, PrincipalId } from './auth'
import { normalizeEmoji } from './emoji'
import { type ResolvedFilter, threadQuery } from './filters'
import { type Identity, MAX_TEXT, type MentionOutcome } from './identity'
import type { Draft, Facet, Log, Reducer, Seq, Tx } from './log'
import { mentionTargets } from './markdown'
import { NUMBER_LABEL, type RootShape, type Rules } from './rules'

/** Labels one write may set, and labels one message may carry. Each event snapshots them all. */
export const MAX_LABELS_PER_WRITE = 64
export const MAX_LABELS_PER_MESSAGE = 128

export type { MentionOutcome }

/**
 * One message as the board sees it, current or as snapshotted on an event. The wire
 * WireMessage is this plus rendering (IDs as strings, author expanded, ISO dates).
 */
export interface MessageView {
  id: Seq
  threadId: Seq
  replyTo: Seq | null
  channel: string
  author: ActorId
  principal: PrincipalId
  profile: string | null
  text: string // '' for a tombstone
  mentions: ActorId[]
  labels: Record<string, string> // {} for a tombstone; includes board.task on task roots
  reactions: Record<string, ActorId[]>
  attachments: { id: string; name: string; type: string; size: number }[]
  blocks: { schema: string; version: number; data: Record<string, unknown> }[]
  /** On a task's root: the task as it is at this view. Older snapshots lack it. */
  task?: WireTask | null
  version: Seq
  revision: Seq
  noSync: boolean
  blind: boolean
  schedule: { id: number; n: number } | null
  createdAt: number
  editedAt: number | null
  deleted: boolean
}

interface Common {
  text: string
  labels: Record<string, string>
  attachments: string[]
  noSync: boolean
  clientId?: string
  /** The board's own client ID (a schedule's send): skips the client ID rules. */
  internalId?: true
  /** Set when a schedule sends it: which schedule, and which send. */
  schedule?: { id: number; n: number }
}

/** A post or reply as validated input. Exactly one of channel / re. */
export type PostCommand = (
  | {
      kind: 'root'
      channel: string
      /** What the write makes the root as, for the channel's rule: a post unless said. */
      shape?: RootShape
    }
  | { kind: 'reply'; re: Seq; after?: Seq }
) &
  Common

export interface MessagesDeps {
  log: Log
  identity: Identity
  /** Blocks in text, checked against their schemas: 400 invalid_block or schema_not_found. */
  blocks(text: string): WireBlock[]
  /** Files a write names, checked and resolved inside it. */
  files(sql: SqlStorage, caller: Caller, ids: string[], channel: string): WireAttachment[]
  /** Tasks: a root's `task` view, and what an edit or delete of a root does to its task. */
  tasks?: {
    view(sql: SqlStorage, id: Seq): WireTask | null
    onRootEdited(tx: Tx, id: Seq, editor: Caller): void
    onRootDeleted(tx: Tx, id: Seq, deleter: Caller): void
  }
  /** The schedules that reply in a thread, as GET /messages/:id shows them to this caller. */
  schedulesOf?(caller: Caller, root: Seq): object[]
  /** Channel rules: what a root must be, and its number. None: every root goes. */
  rules?: Rules
}

interface MessageRow {
  id: number
  thread_id: number
  reply_to: number | null
  channel: string
  author: string
  principal: string
  profile: string | null
  rev: number
  version: number
  client_id: string | null
  no_sync: number
  blind: number
  schedule: string | null
  created_at: number
  edited_at: number | null
  deleted_at: number | null
  [key: string]: SqlStorageValue
}

const iso = (ms: number) => new Date(ms).toISOString()
const notFound = (id: string | number) => new HttpError(404, 'message_not_found', `message not found: #${id}`)
const forbidden = (message: string) => new HttpError(403, 'forbidden', message)

const UUID_V8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export class Messages implements Reducer {
  constructor(
    private sql: SqlStorage,
    private deps: MessagesDeps,
  ) {}

  // ------------------------------------------------------------------ commands

  /**
   * POST /messages. Also the root-posting half of POST /tasks and of a schedule's send.
   *
   *   1. idempotency: clientId given and a message has it?
   *        same principal, same channel (root) or thread (reply) -> return it as it is now (no events)
   *        else -> 409 duplicate_id
   *   2. reply: root = thread of `re` (404 if unreadable); needs read + post in root.channel.
   *      root: needs post in channel (403 even if unreadable: the request named it); blind = !readable.
   *      labels: needs label; any `board.` key -> 400 reserved_label.
   *   3. after (replies only): newest message in the thread, deleted ones included, must be `after`,
   *      else 409 newer_message naming the newer one. `after` not in thread -> 400 invalid_after.
   *   4. text: settle mentions, check blocks.
   *   5. root: the channel's rule (400 rule_failed), and board.number when it numbers roots.
   *   6. append: actor.seen when the actor is new or changed, then message.posted.
   */
  post(caller: Caller, cmd: PostCommand): { message: WireMessage; mentions?: MentionOutcome[] } {
    const { id, mentions } = this.deps.log.write((tx) => this.postIn(tx, caller, cmd))
    return { message: this.wire(this.view(this.sql, id)!), ...(mentions ? { mentions } : {}) }
  }

  /** The same, inside a write someone else opened: POST /tasks, /tasks/batch, a schedule's send. */
  postIn(
    tx: Tx,
    caller: Caller,
    cmd: PostCommand,
  ): { id: Seq; mentions?: MentionOutcome[]; existing: boolean } {
    const access = caller.access
    // A reply needs to read what it answers, replayed or not. Checked before the client id, so
    // a replay can't tell apart messages in a thread the caller no longer reads.
    const target = cmd.kind === 'reply' ? this.row(tx.sql, cmd.re) : null
    if (cmd.kind === 'reply' && (!target || !access.readable(target.channel))) throw notFound(cmd.re)
    if (cmd.clientId !== undefined) {
      if (!cmd.internalId) checkClientId(cmd.clientId, caller.principal.id)
      const existing = this.row(tx.sql, cmd.clientId, 'client_id')
      if (existing) {
        const same =
          existing.principal === caller.principal.id &&
          (cmd.kind === 'root'
            ? existing.thread_id === existing.id && existing.channel === cmd.channel
            : existing.thread_id === target!.thread_id)
        if (!same) {
          throw new HttpError(
            409,
            'duplicate_id',
            `id ${JSON.stringify(cmd.clientId)} was already used for another post: pick a new one`,
          )
        }
        // A replay answers the post as it is now, so it needs what reading it would: a caller
        // narrowed since (x-board-can, or a smaller can map) gets the answer a fresh write would.
        const ch = existing.channel
        if (!access.can('post', ch)) throw forbidden(`posting in ${ch} needs post`)
        if (!access.readable(ch) && !existing.blind) {
          throw new HttpError(
            409,
            'duplicate_id',
            `id ${JSON.stringify(cmd.clientId)} was already used for a post this token can't read now: pick a new one`,
          )
        }
        return { id: existing.id as Seq, existing: true }
      }
    }
    let channel: string
    let root: Seq | null = null
    let replyTo: Seq | null = null
    let blind = false
    if (cmd.kind === 'reply') {
      if (!target) throw notFound(cmd.re)
      channel = target.channel
      root = target.thread_id as Seq
      replyTo = target.id === target.thread_id ? null : (target.id as Seq)
      if (!access.can('post', channel)) throw forbidden(`posting in ${channel} needs post`)
    } else {
      channel = cmd.channel
      if (!access.can('post', channel)) throw forbidden(`posting in ${channel} needs post`)
      blind = !access.readable(channel)
    }
    this.checkLabels(cmd.labels)
    if (Object.keys(cmd.labels).length && !access.can('label', channel)) {
      throw forbidden(`labeling in ${channel} needs label`)
    }
    if (cmd.kind === 'reply' && cmd.after !== undefined) {
      const after = this.row(tx.sql, cmd.after)
      if (!after || after.thread_id !== root) {
        throw new HttpError(400, 'invalid_after', `after: #${cmd.after} isn't a message in thread #${root}`)
      }
      const newest = tx.sql
        .exec<{ id: number }>('SELECT max(id) AS id FROM messages WHERE thread_id = ?', root)
        .one().id
      if (newest !== cmd.after) {
        throw new HttpError(409, 'newer_message', `#${newest} came after #${cmd.after}`)
      }
    }
    const files = cmd.attachments.length ? this.deps.files(tx.sql, caller, cmd.attachments, channel) : []
    this.checkText(cmd.text, files.length)
    const settled = this.deps.identity.settle(tx.sql, caller, cmd.text, root)
    const blocks = this.deps.blocks(settled.text)
    let labels = cmd.labels
    if (cmd.kind === 'root' && this.deps.rules) {
      const rules = this.deps.rules
      if (rules.checkRoot(tx.sql, channel, cmd.shape ?? 'post', blocks).number) {
        labels = { ...labels, [NUMBER_LABEL]: String(rules.nextNumber(tx.sql, channel)) }
      }
    }
    const seen = this.deps.identity.seen(tx, caller.actor)
    if (seen) tx.append(seen)
    const id = tx.append({
      type: 'message.posted',
      messageId: null,
      actor: caller.actor.id,
      payload: {
        channel,
        text: settled.text,
        re: root === null ? null : String(root),
        replyTo: replyTo === null ? null : String(replyTo),
        labels: sortedLabels(labels),
        noSync: cmd.noSync,
        by: byOf(caller),
        origin: null,
        from: null,
        ...(files.length ? { attachments: files } : {}),
        ...(cmd.schedule ? { schedule: { id: `s${cmd.schedule.id}`, n: cmd.schedule.n } } : {}),
        ...(blind ? { blind: true } : {}),
      },
      private: { ...(cmd.clientId !== undefined ? { clientId: cmd.clientId } : {}), blocks },
    })
    return { id, ...(settled.outcomes ? { mentions: settled.outcomes } : {}), existing: false }
  }

  /** POST /messages/:id/edit. Author only. revision mismatch -> 409 revision_conflict. Deleted -> 400 message_deleted. */
  edit(caller: Caller, id: Seq, text: string, revision?: number): { ok: true; mentions?: MentionOutcome[] } {
    return this.deps.log.write((tx) => {
      const row = this.ownWritable(tx.sql, caller, id, 'edit')
      if (revision !== undefined && revision !== row.rev) {
        throw new HttpError(409, 'revision_conflict', `#${id} is at revision ${row.rev}, not ${revision}`)
      }
      if (row.deleted_at !== null) throw new HttpError(400, 'message_deleted', `#${id} is deleted`)
      const files = tx.sql
        .exec<{ n: number }>('SELECT count(*) AS n FROM message_files WHERE message_id = ?', id)
        .one().n
      this.checkText(text, files)
      const settled = this.deps.identity.settle(tx.sql, caller, text, row.thread_id as Seq)
      const blocks = this.deps.blocks(settled.text)
      if (row.thread_id === row.id) this.deps.rules?.checkEdit(tx.sql, row.channel, blocks)
      const seen = this.deps.identity.seen(tx, caller.actor)
      if (seen) tx.append(seen)
      tx.append({
        type: 'message.edited',
        messageId: id,
        actor: caller.actor.id,
        payload: { id: String(id), text: settled.text, by: byOf(caller), from: null },
        private: { blocks },
      })
      if (row.thread_id === row.id) this.deps.tasks?.onRootEdited(tx, id, caller)
      return { ok: true as const, ...(settled.outcomes ? { mentions: settled.outcomes } : {}) }
    })
  }

  /** POST /messages/:id/delete. Author only. Deleting a tombstone again does nothing. */
  delete(caller: Caller, id: Seq, revision?: number): { ok: true } {
    return this.deps.log.write((tx) => {
      const row = this.ownWritable(tx.sql, caller, id, 'delete')
      if (revision !== undefined && revision !== row.rev) {
        throw new HttpError(409, 'revision_conflict', `#${id} is at revision ${row.rev}, not ${revision}`)
      }
      if (row.deleted_at !== null) return { ok: true as const }
      if (row.thread_id === row.id) this.deps.tasks?.onRootDeleted(tx, id, caller)
      tx.append({
        type: 'message.deleted',
        messageId: id,
        actor: caller.actor.id,
        payload: { id: String(id), by: byOf(caller), from: null },
      })
      return { ok: true as const }
    })
  }

  /** POST /messages/:id/reactions. One per actor per emoji: adding twice, or removing what isn't there, appends nothing. */
  react(caller: Caller, id: Seq, emoji: string, remove: boolean): { ok: true } {
    const name = normalizeEmoji(emoji)
    return this.deps.log.write((tx) => {
      const row = this.readable(tx.sql, caller, id)
      if (!caller.access.can('react', row.channel)) throw forbidden(`reacting in ${row.channel} needs react`)
      if (row.deleted_at !== null) throw new HttpError(400, 'message_deleted', `#${id} is deleted`)
      const has =
        tx.sql
          .exec(
            'SELECT 1 FROM reactions WHERE message_id = ? AND emoji = ? AND actor = ?',
            id,
            name,
            caller.actor.id,
          )
          .toArray().length > 0
      if (has !== remove) return { ok: true as const }
      const seen = this.deps.identity.seen(tx, caller.actor)
      if (seen) tx.append(seen)
      tx.append({
        type: remove ? 'reaction.removed' : 'reaction.added',
        messageId: id,
        actor: caller.actor.id,
        payload: { id: String(id), emoji: name, by: byOf(caller), from: null },
      })
      return { ok: true as const }
    })
  }

  /**
   * POST /messages/:id/labels. `if` (<= 16 keys, value or null) checked against current labels in the
   * same write: mismatch -> 409 label_conflict naming the label, never its value. board.* in set/unset
   * -> 400 reserved_label, but board.* in `if` is allowed (task state guards). No-op changes append nothing.
   */
  label(
    caller: Caller,
    id: Seq,
    change: { set?: Record<string, string>; unset?: string[]; if?: Record<string, string | null> },
  ): { ok: true } {
    const set = change.set ?? {}
    const unset = change.unset ?? []
    this.checkLabels(set)
    for (const key of unset) if (key.startsWith('board.')) throw reserved(key)
    const both = unset.find((k) => Object.hasOwn(set, k))
    if (both) throw new HttpError(400, 'invalid_request', `${both} is both set and unset`)
    return this.deps.log.write((tx) => {
      const row = this.readable(tx.sql, caller, id)
      if (!caller.access.can('label', row.channel)) throw forbidden(`labeling in ${row.channel} needs label`)
      if (row.deleted_at !== null) throw new HttpError(400, 'message_deleted', `#${id} is deleted`)
      const current = this.labelsOf(tx.sql, id)
      for (const [key, want] of Object.entries(change.if ?? {})) {
        const have = Object.hasOwn(current, key) ? current[key] : null
        if (want === null && have !== null) throw new HttpError(409, 'label_conflict', `${key} is set`)
        if (want !== null && have !== want) throw new HttpError(409, 'label_conflict', `${key} isn't ${want}`)
      }
      const changedSet: Record<string, string> = {}
      for (const [k, v] of Object.entries(set)) if (current[k] !== v) changedSet[k] = v
      const changedUnset = unset.filter((k) => Object.hasOwn(current, k))
      if (!Object.keys(changedSet).length && !changedUnset.length) return { ok: true as const }
      const after =
        Object.keys(current).length +
        Object.keys(changedSet).filter((k) => !Object.hasOwn(current, k)).length -
        changedUnset.length
      // Only a write that grows the message past the cap: one already over it (a task's
      // board.task on a full message, or labels from before the cap) can still change or shed them.
      if (after > MAX_LABELS_PER_MESSAGE && after > Object.keys(current).length) {
        throw new HttpError(
          400,
          'invalid_request',
          `labels: a message carries at most ${MAX_LABELS_PER_MESSAGE} labels; this would make ${after}`,
        )
      }
      const seen = this.deps.identity.seen(tx, caller.actor)
      if (seen) tx.append(seen)
      tx.append({
        type: 'labels.changed',
        messageId: id,
        actor: caller.actor.id,
        payload: { id: String(id), set: sortedLabels(changedSet), unset: changedUnset, by: byOf(caller) },
      })
      return { ok: true as const }
    })
  }

  /** POST /channels. Existing: 200 { created: false }. New: channel.created event, 201. Needs post + read. */
  createChannel(caller: Caller, path: string): { channel: object; created: boolean } {
    if (!caller.access.can('post', path) || !caller.access.readable(path)) {
      throw forbidden(`making ${path} needs post and read there`)
    }
    return this.deps.log.write((tx) => {
      const existing = this.channelRow(tx.sql, path)
      if (existing) return { channel: existing, created: false }
      const seen = this.deps.identity.seen(tx, caller.actor)
      if (seen) tx.append(seen)
      tx.append({
        type: 'channel.created',
        messageId: null,
        actor: caller.actor.id,
        payload: { channel: path, by: byOf(caller) },
      })
      return { channel: this.channelRow(tx.sql, path)!, created: true }
    })
  }

  private checkLabels(labels: Record<string, string>): void {
    const n = Object.keys(labels).length
    if (n > MAX_LABELS_PER_WRITE) {
      throw new HttpError(
        400,
        'invalid_request',
        `labels: at most ${MAX_LABELS_PER_WRITE} in one write, got ${n}`,
      )
    }
    for (const [key, value] of Object.entries(labels)) {
      if (key.startsWith('board.')) throw reserved(key)
      if (key === 'constructor' || key === 'prototype' || key === '__proto__') {
        throw new HttpError(400, 'invalid_request', `labels: ${key} can't be a label key`)
      }
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the rule is "no control characters"
      if (/[\u0000-\u001f\u007f]/.test(value)) {
        throw new HttpError(400, 'invalid_request', `labels.${key}: a value can't hold control characters`)
      }
    }
  }

  private checkText(text: string, files: number): void {
    if (text.length > MAX_TEXT) {
      throw new HttpError(
        400,
        'text_too_long',
        `text is ${text.length} characters; a message holds ${MAX_TEXT}`,
      )
    }
    if (text.length === 0 && files === 0)
      throw new HttpError(400, 'invalid_request', 'text: empty, with no attachments')
  }

  /** A message the caller may read, else 404. */
  private readable(sql: SqlStorage, caller: Caller, id: Seq): MessageRow {
    const row = this.row(sql, id)
    if (!row || !caller.access.readable(row.channel)) throw notFound(id)
    return row
  }

  /** A message the caller wrote and may still change, for edit and delete. */
  private ownWritable(sql: SqlStorage, caller: Caller, id: Seq, what: 'edit' | 'delete'): MessageRow {
    const row = this.row(sql, id)
    if (!row) throw notFound(id)
    const own = row.author === caller.actor.id || (!caller.asProfile && row.principal === caller.principal.id)
    // A blind post (its author couldn't read the channel) stays its author's to change.
    if (!caller.access.readable(row.channel) && !(row.blind && own)) throw notFound(id)
    if (!own) throw forbidden(`only its author may ${what} #${id}`)
    if (!caller.access.can('post', row.channel)) throw forbidden(`${what} in ${row.channel} needs post`)
    return row
  }

  private row(sql: SqlStorage, key: string | number, column: 'id' | 'client_id' = 'id'): MessageRow | null {
    return sql.exec<MessageRow>(`SELECT * FROM messages WHERE ${column} = ?`, key).toArray()[0] ?? null
  }

  private labelsOf(sql: SqlStorage, id: number): Record<string, string> {
    const out: Record<string, string> = {}
    for (const r of sql
      .exec<{ key: string; value: string }>(
        'SELECT key, value FROM labels WHERE message_id = ? ORDER BY key',
        id,
      )
      .toArray())
      out[r.key] = r.value
    return out
  }

  private channelRow(sql: SqlStorage, path: string): object | null {
    const r = sql
      .exec<{ path: string; last_index: number | null; messages: number; threads: number }>(
        'SELECT path, last_index, messages, threads FROM channels WHERE path = ?',
        path,
      )
      .toArray()[0]
    return r ? channelView(r) : null
  }

  // ------------------------------------------------------------------ reducer

  /**
   * message.posted   insert messages, message_texts(rev = seq), labels, mentions, channel_numbers
   *                  (a root with board.number);
   *                  upsert channels (count, last_index); insert or bump threads (reply_count, last_*).
   * message.edited   new message_texts row (rev = seq), messages.rev/version/edited_at/search, mentions.
   * message.deleted  tombstone: rev row with '', delete labels/reactions/mentions/files;
   *                  threads: recount replies, recompute last_reply_id/last_seq.
   * reaction.*       reactions rows; version.
   * labels.changed   labels rows; version.
   * channel.created  channels row.
   * anything else about a message (task.*): its `version`.
   */
  apply(tx: Tx, seq: Seq, at: number, draft: Draft): void {
    const sql = tx.sql
    const p = draft.payload as Record<string, any>
    const priv = (draft.private ?? {}) as { clientId?: string; blocks?: unknown[] }
    switch (draft.type) {
      case 'message.posted': {
        const root = p.re === null ? seq : Number(p.re)
        const by = p.by as { actor: string; principal: string; profile: string | null }
        sql.exec(
          `INSERT INTO messages (id, thread_id, reply_to, channel, author, principal, profile, rev, version, client_id,
             no_sync, blind, schedule, created_at, search)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          seq,
          root,
          p.replyTo === null ? null : Number(p.replyTo),
          p.channel,
          by.actor,
          by.principal,
          by.profile,
          seq,
          seq,
          priv.clientId ?? null,
          p.noSync ? 1 : 0,
          p.blind ? 1 : 0,
          p.schedule
            ? JSON.stringify({ id: Number(String(p.schedule.id).replace(/^s/, '')), n: p.schedule.n })
            : null,
          at,
          searchText(p.text),
        )
        this.writeText(sql, seq, seq, p.text, priv.blocks ?? [])
        ;((p.attachments ?? []) as WireAttachment[]).forEach((file, n) => {
          sql.exec(
            'INSERT OR IGNORE INTO message_files (message_id, attachment_id, n) VALUES (?, ?, ?)',
            seq,
            file.id,
            n,
          )
        })
        for (const [k, v] of Object.entries(p.labels as Record<string, string>)) {
          sql.exec('INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?)', seq, k, v)
        }
        const number = (p.labels as Record<string, string>)[NUMBER_LABEL]
        if (number !== undefined && root === seq) {
          sql.exec(
            `INSERT INTO channel_numbers (channel, last) VALUES (?, ?)
             ON CONFLICT (channel) DO UPDATE SET last = max(last, excluded.last)`,
            p.channel,
            Number(number),
          )
        }
        sql.exec(
          `INSERT INTO channels (path, created_seq, last_index, messages, threads) VALUES (?, ?, ?, 1, ?)
           ON CONFLICT (path) DO UPDATE SET last_index = excluded.last_index, messages = messages + 1,
             threads = threads + excluded.threads`,
          p.channel,
          seq,
          seq,
          root === seq ? 1 : 0,
        )
        if (root === seq) {
          sql.exec(
            'INSERT INTO threads (root_id, channel, last_seq, last_reply_id, reply_count) VALUES (?, ?, ?, NULL, 0)',
            seq,
            p.channel,
            seq,
          )
        } else {
          sql.exec(
            'UPDATE threads SET reply_count = reply_count + 1, last_reply_id = ?, last_seq = ? WHERE root_id = ?',
            seq,
            seq,
            root,
          )
        }
        return
      }
      case 'message.edited': {
        const id = draft.messageId!
        sql.exec(
          'UPDATE messages SET rev = ?, version = ?, edited_at = ?, search = ? WHERE id = ?',
          seq,
          seq,
          at,
          searchText(p.text),
          id,
        )
        this.writeText(sql, id, seq, p.text, priv.blocks ?? [])
        return
      }
      case 'message.deleted': {
        const id = draft.messageId!
        sql.exec(
          "UPDATE messages SET rev = ?, version = ?, deleted_at = ?, search = '' WHERE id = ?",
          seq,
          seq,
          at,
          id,
        )
        this.writeText(sql, id, seq, '', [])
        for (const t of ['labels', 'reactions', 'message_files'])
          sql.exec(`DELETE FROM ${t} WHERE message_id = ?`, id)
        const { thread_id: root } = sql
          .exec<{ thread_id: number }>('SELECT thread_id FROM messages WHERE id = ?', id)
          .one()
        if (root !== id) {
          const live = sql
            .exec<{ n: number; last: number | null }>(
              'SELECT count(*) AS n, max(id) AS last FROM messages WHERE thread_id = ? AND id != thread_id AND deleted_at IS NULL',
              root,
            )
            .one()
          sql.exec(
            'UPDATE threads SET reply_count = ?, last_reply_id = ?, last_seq = ? WHERE root_id = ?',
            live.n,
            live.last,
            live.last ?? root,
            root,
          )
        }
        return
      }
      case 'reaction.added':
        sql.exec(
          'INSERT OR IGNORE INTO reactions (message_id, emoji, actor, seq) VALUES (?, ?, ?, ?)',
          draft.messageId!,
          p.emoji,
          p.by.actor,
          seq,
        )
        break
      case 'reaction.removed':
        sql.exec(
          'DELETE FROM reactions WHERE message_id = ? AND emoji = ? AND actor = ?',
          draft.messageId!,
          p.emoji,
          p.by.actor,
        )
        break
      case 'labels.changed':
        for (const [k, v] of Object.entries(p.set as Record<string, string>)) {
          sql.exec(
            'INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value',
            draft.messageId!,
            k,
            v,
          )
        }
        for (const k of p.unset as string[]) {
          sql.exec('DELETE FROM labels WHERE message_id = ? AND key = ?', draft.messageId!, k)
        }
        break
      case 'channel.created':
        sql.exec(
          'INSERT INTO channels (path, created_seq) VALUES (?, ?) ON CONFLICT (path) DO NOTHING',
          p.channel,
          seq,
        )
        return
      case 'actor.seen':
        return
    }
    if (draft.messageId !== null)
      sql.exec('UPDATE messages SET version = ? WHERE id = ?', seq, draft.messageId)
  }

  private writeText(sql: SqlStorage, id: number, rev: number, text: string, blocks: unknown[]): void {
    const mentions = mentionTargets(text)
    sql.exec(
      'INSERT INTO message_texts (message_id, rev, text, mentions, blocks) VALUES (?, ?, ?, ?, ?)',
      id,
      rev,
      text,
      JSON.stringify(mentions),
      JSON.stringify(blocks),
    )
    sql.exec('DELETE FROM mentions WHERE message_id = ?', id)
    for (const actor of mentions) {
      sql.exec('INSERT OR IGNORE INTO mentions (message_id, actor) VALUES (?, ?)', id, actor)
    }
  }

  // ------------------------------------------------------------------ reads

  /** The snapshot function the Log uses, and the base of every read. null when no such message. */
  view(sql: SqlStorage, id: Seq): MessageView | null {
    const row = sql
      .exec<MessageRow & { text: string; mentions: string; blocks: string }>(
        `SELECT m.*, t.text AS text, t.mentions AS mentions, t.blocks AS blocks
         FROM messages m JOIN message_texts t ON t.message_id = m.id AND t.rev = m.rev WHERE m.id = ?`,
        id,
      )
      .toArray()[0]
    if (!row) return null
    const reactions: Record<string, ActorId[]> = {}
    for (const r of sql
      .exec<{ emoji: string; actor: string }>(
        'SELECT emoji, actor FROM reactions WHERE message_id = ? ORDER BY seq',
        id,
      )
      .toArray()) {
      if (!reactions[r.emoji]) reactions[r.emoji] = []
      reactions[r.emoji]!.push(r.actor as ActorId)
    }
    const attachments = sql
      .exec<{ id: string; name: string; type: string; size: number }>(
        `SELECT a.id, a.name, a.type, a.size FROM message_files f JOIN attachments a ON a.id = f.attachment_id
         WHERE f.message_id = ? ORDER BY f.n`,
        id,
      )
      .toArray()
      .map((a) => ({ id: a.id, name: a.name, type: a.type, size: a.size }))
    return {
      id: row.id as Seq,
      threadId: row.thread_id as Seq,
      replyTo: row.reply_to as Seq | null,
      channel: row.channel,
      author: row.author as ActorId,
      principal: row.principal as PrincipalId,
      profile: row.profile,
      text: row.text,
      mentions: JSON.parse(row.mentions),
      labels: this.labelsOf(sql, id),
      reactions,
      attachments,
      blocks: JSON.parse(row.blocks),
      version: row.version as Seq,
      revision: row.rev as Seq,
      noSync: row.no_sync === 1,
      blind: row.blind === 1,
      schedule: row.schedule ? JSON.parse(row.schedule) : null,
      createdAt: row.created_at,
      editedAt: row.edited_at,
      deleted: row.deleted_at !== null,
      task: row.thread_id === row.id ? (this.deps.tasks?.view(sql, id) ?? null) : null,
    }
  }

  /** What filters see of a message: kept on each event, before and after. */
  facet(sql: SqlStorage, view: MessageView): Facet {
    return {
      author: view.author,
      mentions: view.mentions,
      labels: view.labels,
      rootLabels: view.threadId === view.id ? null : this.labelsOf(sql, view.threadId),
      text: searchText(view.text),
      deleted: view.deleted,
    }
  }

  /** Render for the wire, in the reference's key order. */
  wire(view: MessageView): WireMessage {
    const task = view.task
    return {
      id: String(view.id),
      channel: view.channel,
      text: view.text,
      re: view.threadId === view.id ? null : String(view.threadId),
      replyTo: view.replyTo === null ? null : String(view.replyTo),
      thread: String(view.threadId),
      labels: view.labels,
      reactions: view.reactions,
      by: { actor: view.author, principal: view.principal, profile: view.profile },
      noSync: view.noSync,
      origin: null,
      from: null,
      createdAt: iso(view.createdAt),
      editedAt: view.editedAt === null ? null : iso(view.editedAt),
      deleted: view.deleted,
      undelivered: {},
      attachments: view.attachments,
      links: [],
      version: view.version,
      revision: view.revision,
      author: this.deps.identity.author(view.author),
      blocks: view.blocks,
      ...(view.schedule ? { schedule: { id: `s${view.schedule.id}`, n: view.schedule.n } } : {}),
      ...(view.blind ? { blind: true as const } : {}),
      ...(task ? { task } : {}),
    }
  }

  /** Where a message is and who wrote it, for other modules' checks. null when there's none. */
  meta(
    sql: SqlStorage,
    id: number,
  ): {
    id: Seq
    threadId: Seq
    channel: string
    author: ActorId
    principal: PrincipalId
    deleted: boolean
  } | null {
    const row = this.row(sql, id)
    if (!row) return null
    return {
      id: row.id as Seq,
      threadId: row.thread_id as Seq,
      channel: row.channel,
      author: row.author as ActorId,
      principal: row.principal as PrincipalId,
      deleted: row.deleted_at !== null,
    }
  }

  /** Labels a write sets: no `board.` key, no control characters. */
  checkNewLabels(labels: Record<string, string>): void {
    this.checkLabels(labels)
  }

  /** The thread a message is in, or null when there's no such message. */
  threadOf(id: Seq): Seq | null {
    return (this.row(this.sql, id)?.thread_id as Seq | undefined) ?? null
  }

  /** GET /messages?channel&after&limit. One channel, oldest first. */
  channelMessages(
    caller: Caller,
    channel: string,
    after: Seq | null,
    limit: number,
  ): { messages: WireMessage[]; cursor: string } {
    const head = this.deps.log.head()
    if (!caller.access.readable(channel)) return { messages: [], cursor: String(head) }
    const ids =
      after === null
        ? this.sql
            .exec<{ id: number }>(
              'SELECT id FROM messages WHERE channel = ? ORDER BY id DESC LIMIT ?',
              channel,
              limit,
            )
            .toArray()
            .reverse()
        : this.sql
            .exec<{ id: number }>(
              'SELECT id FROM messages WHERE channel = ? AND id > ? ORDER BY id LIMIT ?',
              channel,
              after,
              limit,
            )
            .toArray()
    const messages = ids.map((r) => this.wire(this.view(this.sql, r.id as Seq)!))
    // A full page read on from `after` stops at its last message; anything else reached the head.
    const cursor = after !== null && ids.length === limit ? ids[ids.length - 1]!.id : head
    return { messages, cursor: String(cursor) }
  }

  /** GET /threads. */
  threads(
    caller: Caller,
    f: ResolvedFilter,
    page: { after?: Seq; before?: { lastSeq: Seq; rootId: Seq }; limit: number },
  ): { threads: WireThreadSummary[]; cursor: string; older?: string | null } {
    const head = this.deps.log.head()
    const q = threadQuery(f, caller.access, { ...page, limit: page.limit + 1 })
    let rows = this.sql.exec<{ root_id: number; last_seq: number }>(q.sql, ...q.params).toArray()
    const more = rows.length > page.limit
    rows = rows.slice(0, page.limit)
    if (page.after === undefined) rows.reverse()
    const threads = rows.map((r) => this.summary(r.root_id as Seq))
    if (page.after !== undefined) return { threads, cursor: String(head) }
    const oldest = rows[0]
    return {
      threads,
      cursor: String(head),
      older: more && oldest ? `${oldest.last_seq}.${oldest.root_id}` : null,
    }
  }

  summary(root: Seq): WireThreadSummary {
    const t = this.sql
      .exec<{ reply_count: number; last_reply_id: number | null }>(
        'SELECT reply_count, last_reply_id FROM threads WHERE root_id = ?',
        root,
      )
      .one()
    return {
      message: this.wire(this.view(this.sql, root)!),
      replies: t.reply_count,
      last: t.last_reply_id === null ? null : this.wire(this.view(this.sql, t.last_reply_id as Seq)!),
    }
  }

  /** GET /messages/:id: the thread around any message, plus the caller's visible schedules on it. */
  thread(
    caller: Caller,
    id: Seq,
    after: string | null,
    limit: number | null,
  ): { message: WireMessage; replies: WireMessage[]; cursor: string; schedules: object[] } {
    const row = this.row(this.sql, id)
    if (!row || !caller.access.readable(row.channel)) throw notFound(id)
    const root = row.thread_id
    let afterId: number | null = null
    if (after !== null) {
      const a = /^\d{1,15}$/.test(after) ? this.row(this.sql, Number(after)) : null
      if (!a || a.thread_id !== root) {
        throw new HttpError(
          400,
          'invalid_cursor',
          `after: ${JSON.stringify(after)} isn't a message in thread #${root}`,
        )
      }
      afterId = a.id
    }
    let ids: { id: number }[]
    if (afterId !== null) {
      ids = this.sql
        .exec<{ id: number }>(
          'SELECT id FROM messages WHERE thread_id = ? AND id != thread_id AND id > ? ORDER BY id LIMIT ?',
          root,
          afterId,
          limit ?? -1,
        )
        .toArray()
    } else if (limit !== null) {
      ids = this.sql
        .exec<{ id: number }>(
          'SELECT id FROM messages WHERE thread_id = ? AND id != thread_id ORDER BY id DESC LIMIT ?',
          root,
          limit,
        )
        .toArray()
        .reverse()
    } else {
      ids = this.sql
        .exec<{ id: number }>(
          'SELECT id FROM messages WHERE thread_id = ? AND id != thread_id ORDER BY id',
          root,
        )
        .toArray()
    }
    return {
      message: this.wire(this.view(this.sql, root as Seq)!),
      replies: ids.map((r) => this.wire(this.view(this.sql, r.id as Seq)!)),
      cursor: String(this.deps.log.head()),
      schedules: this.deps.schedulesOf?.(caller, root as Seq) ?? [],
    }
  }

  /** GET /posts/:id. Only the caller's principal's own client IDs; anyone else's is 404 post_not_found. */
  byClientId(caller: Caller, clientId: string): { message: WireMessage } {
    const row = this.row(this.sql, clientId, 'client_id')
    if (!row || row.principal !== caller.principal.id || !caller.access.readable(row.channel)) {
      throw new HttpError(404, 'post_not_found', `no post of yours has id ${JSON.stringify(clientId)}`)
    }
    return { message: this.wire(this.view(this.sql, row.id as Seq)!) }
  }

  /** GET /channels?prefix&limit&after. Readable channels only, by path, with counts. */
  channels(
    caller: Caller,
    prefix: string | null,
    limit: number,
    after: string | null,
  ): { channels: object[]; cursor: string; next: string | null } {
    const readable = caller.access.sqlReadable('path')
    const where = [readable.sql]
    const params: (string | number)[] = [...readable.params]
    if (prefix !== null) {
      where.push('substr(path, 1, ?) = ?')
      params.push(prefix.length, prefix)
    }
    if (after !== null) {
      where.push('path > ?')
      params.push(after)
    }
    const rows = this.sql
      .exec<{ path: string; last_index: number | null; messages: number; threads: number }>(
        `SELECT path, last_index, messages, threads FROM channels WHERE ${where.join(' AND ')} ORDER BY path LIMIT ?`,
        ...params,
        limit + 1,
      )
      .toArray()
    const more = rows.length > limit
    const page = rows.slice(0, limit)
    return {
      channels: page.map(channelView),
      cursor: String(this.deps.log.head()),
      next: more ? page[page.length - 1]!.path : null,
    }
  }
}

function channelView(r: {
  path: string
  last_index: number | null
  messages: number
  threads: number
}): object {
  return {
    path: r.path,
    ...(r.last_index !== null ? { lastIndex: r.last_index } : {}),
    messages: r.messages,
    threads: r.threads,
  }
}

export function byOf(caller: Caller): { actor: string; principal: string; profile: string | null } {
  return { actor: caller.actor.id, principal: caller.principal.id, profile: caller.actor.profile }
}

function reserved(key: string): HttpError {
  return new HttpError(400, 'reserved_label', `${key}: labels under board. are the board's own`)
}

function sortedLabels(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/** Lowercased the way JS does it, so `text=` matches in any case beyond ASCII. */
export function searchText(text: string): string {
  return text.normalize('NFC').toLowerCase()
}

/** The protocol's client ID rules. 400 invalid_request. */
export function checkClientId(id: string, principal: string): void {
  const bad = (why: string) => new HttpError(400, 'invalid_request', `id: ${why}`)
  if (id.length < 1 || id.length > 200) throw bad('1 to 200 characters')
  if (UUID_V8.test(id)) throw bad("a UUIDv8 is the board's own")
  if (id.startsWith('sync:')) throw bad("a sync: ID is sync's own")
  if (id.startsWith('board:')) throw bad("a board: ID is the board's own")
  if (id.startsWith('key:') && !new RegExp(`^key:${escapeRe(principal)}:[0-9a-f]{32}$`).test(id)) {
    throw bad(`a key: ID is key:${principal}:<32 hex>`)
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
