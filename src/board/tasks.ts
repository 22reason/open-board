/**
 * Tasks: a thread with a state. Owns tables: tasks, task_needs, task_batches; and the root's
 * `board.task` label row (written by this reducer, so the label and the state can't disagree
 * except for the lease-expiry lag the protocol allows).
 *
 * `transition()` is a pure function over a TaskRow and a command: it holds every rule about who
 * may change a task and from which state, and answers the events to append or throws the
 * protocol's error. The class wraps it with SQL: it loads the row, resolves what needs the
 * database (prerequisites, the cycle walk, dependents to ready), and appends inside one
 * log.write, so racing claims serialize and exactly one wins.
 *
 *   waiting --(all needs completed)--> ready --claim--> claimed --complete--> completed
 *      ^                                 ^  <--release/expire--'   '--fail--> failed --reopen--> ready
 *      '----(needs changed)-------------'   block/unblock from waiting|ready|claimed <-> blocked
 *   cancel from anything not completed/canceled
 *
 * A claimed task whose lease ran out is effectively ready the moment it runs out: claims and
 * GET /tasks?state=ready see it at once. The DO alarm appends task.expired at claim_until, which
 * moves the stored state and the label.
 */

import { HttpError, type TaskState, type WireBy, type WireMessage, type WireTask } from '../protocol/wire'
import type { Access } from './access'
import type { ActorId, Caller, PrincipalId } from './auth'
import type { LabelCond } from './filters'
import type { Identity } from './identity'
import { type Draft, type Log, parseMessageId, type Reducer, type Seq, type Tx } from './log'
import { byOf, type MentionOutcome, type Messages, type PostCommand } from './messages'
import type { Rules } from './rules'

export interface TaskRow {
  id: Seq
  channel: string
  state: TaskState
  owner: PrincipalId
  by: ActorId
  for: ActorId | null
  needs: Seq[]
  epoch: number
  claim: { actor: ActorId; tokenHash: string; until: number } | null
  blocked: { kind: string | null; reason: string } | null
  result: string | null
  reason: string | null
}

/** A claim's write carries its epoch and the hash of its token (hashed before the write). */
export interface Proof {
  epoch: number
  tokenHash: string
}

/**
 * Leases: the protocol's default is 900 s. The local board takes 30 to 3600 s and gives what's
 * asked; this board gives at most 900 (its cap, which the protocol wants at least 300).
 */
export const LEASE = { defaultS: 900, minS: 30, maxS: 3600, capS: 900 } as const
export const LIMITS = {
  needs: 20,
  noteChars: 1000,
  kindChars: 64,
  fromOwners: 32,
  batch: 100,
  needsWalk: 500,
} as const

export const EDITED_REASON = 'its text was edited by someone who does not own the task'
const PROFILE = /^[a-z][a-z0-9-]{0,31}$/

const iso = (ms: number) => new Date(ms).toISOString()
const invalid = (message: string) => new HttpError(400, 'invalid_request', message)
const conflict = (
  code: 'task_claimed' | 'task_assigned' | 'task_waiting' | 'task_blocked' | 'task_finished' | 'claim_lost',
  message: string,
) => new HttpError(409, code, message)
const invalidNeeds = (need: string | number, why: string) =>
  new HttpError(400, 'invalid_needs', `needs: #${need} ${why}`)

/** A lease asked for in seconds, as this board gives it, in ms. Outside 30..3600 -> 400. */
export function leaseMs(asked: number | undefined): number {
  if (asked !== undefined && !(asked >= LEASE.minS && asked <= LEASE.maxS)) {
    throw invalid(`lease: a lease is ${LEASE.minS} to ${LEASE.maxS} seconds`)
  }
  return Math.min(asked ?? LEASE.defaultS, LEASE.capS) * 1000
}

/** The actor a task is assigned to: one of its owner's profiles, or null for anyone. */
export function ownActor(owner: string, actor: string | null | undefined): ActorId | null {
  if (actor === undefined || actor === null) return null
  if (!actor.startsWith(`${owner}+`) || !PROFILE.test(actor.slice(owner.length + 1))) {
    throw invalid(`for: a task is assigned to one of its owner's profiles, ${owner}+<profile>, got ${actor}`)
  }
  return actor as ActorId
}

// ------------------------------------------------------------------ the pure state machine

/** Who is asking, and what their access gives them in the task's channel. */
export interface Who {
  actor: ActorId
  principal: PrincipalId
  asProfile: boolean
  /** manage in the task's channel */
  manage: boolean
  /** post or label there: what an owner needs to change its task */
  write: boolean
  /** label there: what a claim needs */
  label: boolean
  by: WireBy
}

export function whoOf(caller: Caller, channel: string): Who {
  const a = caller.access
  return {
    actor: caller.actor.id,
    principal: caller.principal.id,
    asProfile: caller.asProfile,
    manage: a.can('manage', channel),
    write: a.can('post', channel) || a.can('label', channel),
    label: a.can('label', channel),
    by: byOf(caller),
  }
}

export type TaskCommand =
  | { kind: 'claim'; tokenHash: string; until: number }
  | { kind: 'renew'; proof: Proof; until: number }
  | { kind: 'release'; proof: Proof }
  | { kind: 'complete'; proof: Proof; result: string | null }
  | { kind: 'fail'; proof: Proof; reason: string }
  | { kind: 'block'; reason: string; blockKind: string | null; proof?: Proof }
  /** `needsCompleted` reads whether every task it waits for has completed; asked only when it matters. */
  | { kind: 'unblock'; needsCompleted: () => boolean }
  | { kind: 'reopen' }
  | { kind: 'cancel'; reason: string }
  | { kind: 'assign'; for: string | null }
  /**
   * `resolve` checks the new prerequisites (readable tasks, none canceled) and says whether all
   * completed; `acyclic` refuses the ones added if any of them waits for this task already.
   */
  | {
      kind: 'needs'
      resolve: () => { ids: Seq[]; completed: boolean }
      acyclic: (added: Seq[]) => void
    }
  /** The root was edited by someone who doesn't own the task. */
  | { kind: 'edited' }
  /** The root was deleted. */
  | { kind: 'deleted' }
  /** The alarm, at the lease's end. */
  | { kind: 'expire' }

export const lapsed = (row: TaskRow, now: number) => row.state === 'claimed' && row.claim!.until <= now
export const stateNow = (row: TaskRow, now: number): TaskState => (lapsed(row, now) ? 'ready' : row.state)
const finished = (state: TaskState) => state === 'completed' || state === 'failed' || state === 'canceled'

/** The owner's principal as itself, or the profile that made it a task. Not another profile. */
export const ownedBy = (row: TaskRow, who: Pick<Who, 'actor' | 'principal' | 'asProfile'>) =>
  row.owner === who.principal && (!who.asProfile || row.by === who.actor)

function owns(row: TaskRow, who: Who): void {
  if (who.manage) return
  if (ownedBy(row, who) && who.write) return
  throw new HttpError(
    403,
    'task_not_owned',
    `#${row.id} is someone else's task: its owner as itself, the profile that made it, or manage in ${row.channel}, changes it`,
  )
}

function fenced(row: TaskRow, proof: Proof, now: number): void {
  const c = row.claim
  if (
    !(
      row.state === 'claimed' &&
      c !== null &&
      row.epoch === proof.epoch &&
      c.until > now &&
      c.tokenHash === proof.tokenHash
    )
  ) {
    throw conflict('claim_lost', `this claim on #${row.id} is over: claim it again`)
  }
}

function claimable(row: TaskRow, who: Who, now: number): void {
  if (row.state === 'waiting') {
    throw conflict('task_waiting', `#${row.id} waits for ${row.needs.map((n) => `#${n}`).join(', ')}`)
  }
  if (row.state === 'blocked') {
    throw conflict('task_blocked', `#${row.id} is held for a person: ${row.blocked?.reason ?? ''}`)
  }
  if (finished(row.state)) throw conflict('task_finished', `#${row.id} is ${row.state}`)
  if (row.for !== null && !(row.for === who.actor && row.owner === who.principal)) {
    throw conflict('task_assigned', `#${row.id} is assigned to ${row.for}`)
  }
  if (row.state === 'claimed' && !lapsed(row, now)) {
    throw conflict('task_claimed', `#${row.id} is claimed until ${iso(row.claim!.until)}`)
  }
}

/**
 * (row, command, who, now) -> the events to append, in order, or a thrown HttpError.
 * `who` is null only for the alarm's `expire`.
 */
export function transition(row: TaskRow, cmd: TaskCommand, who: Who | null, now: number): Draft[] {
  const about = { id: String(row.id) }
  const by = (type: Draft['type'], payload: Record<string, unknown>, extra: Partial<Draft> = {}): Draft => ({
    type,
    messageId: row.id,
    actor: who!.actor,
    payload: { ...about, ...payload, by: who!.by },
    ...extra,
  })
  const server = (type: Draft['type'], payload: Record<string, unknown> = {}): Draft => ({
    type,
    messageId: row.id,
    actor: null,
    payload: { ...about, ...payload },
  })
  switch (cmd.kind) {
    case 'claim': {
      if (!who!.label) throw new HttpError(403, 'forbidden', `claiming a task in ${row.channel} needs label`)
      claimable(row, who!, now)
      return [
        ...(row.state === 'claimed' ? [server('task.expired', { epoch: row.epoch })] : []),
        by(
          'task.claimed',
          { epoch: row.epoch + 1, until: iso(cmd.until) },
          { private: { tokenHash: cmd.tokenHash } },
        ),
      ]
    }
    case 'renew':
      fenced(row, cmd.proof, now)
      return [by('task.renewed', { epoch: row.epoch, until: iso(cmd.until) }, { bookkeeping: true })]
    case 'release':
      fenced(row, cmd.proof, now)
      return [by('task.released', { epoch: row.epoch })]
    case 'complete':
      fenced(row, cmd.proof, now)
      return [by('task.completed', { epoch: row.epoch, result: cmd.result })]
    case 'fail':
      fenced(row, cmd.proof, now)
      return [by('task.failed', { epoch: row.epoch, reason: cmd.reason })]
    case 'block': {
      if (cmd.proof) fenced(row, cmd.proof, now)
      else {
        owns(row, who!)
        const state = stateNow(row, now)
        if (state === 'claimed') {
          throw conflict(
            'task_claimed',
            `#${row.id} is claimed until ${iso(row.claim!.until)}: only its claim holds it`,
          )
        }
        if (state === 'blocked')
          throw conflict('task_blocked', `#${row.id} is held already: ${row.blocked?.reason ?? ''}`)
        if (finished(state)) throw conflict('task_finished', `#${row.id} is ${state}`)
      }
      return [by('task.blocked', { kind: cmd.blockKind, reason: cmd.reason })]
    }
    case 'unblock': {
      owns(row, who!)
      if (finished(row.state)) throw conflict('task_finished', `#${row.id} is ${row.state}`)
      if (row.state !== 'blocked') return []
      const ready = row.needs.length > 0 && cmd.needsCompleted()
      return [by('task.unblocked', {}), ...(ready ? [server('task.ready')] : [])]
    }
    case 'reopen':
      owns(row, who!)
      if (row.state === 'completed' || row.state === 'canceled') {
        throw conflict('task_finished', `#${row.id} is ${row.state}`)
      }
      return row.state === 'failed' ? [by('task.reopened', {})] : []
    case 'assign': {
      owns(row, who!)
      const assigned = ownActor(row.owner, cmd.for)
      if (finished(row.state)) throw conflict('task_finished', `#${row.id} is ${row.state}`)
      return row.for === assigned ? [] : [by('task.assigned', { for: assigned })]
    }
    case 'needs': {
      owns(row, who!)
      if (finished(row.state)) throw conflict('task_finished', `#${row.id} is ${row.state}`)
      const over = lapsed(row, now)
      if (row.state === 'claimed' && !over) {
        throw conflict(
          'task_claimed',
          `#${row.id} is claimed until ${iso(row.claim!.until)}: what it needs changes once no one holds it`,
        )
      }
      const { ids, completed } = cmd.resolve()
      if (ids.length === row.needs.length && ids.every((n) => row.needs.includes(n))) return []
      cmd.acyclic(ids.filter((n) => !row.needs.includes(n)))
      return [
        ...(over ? [server('task.expired', { epoch: row.epoch })] : []),
        by('task.needs_changed', { needs: ids.map(String) }),
        ...(ids.length > 0 && completed && row.state !== 'blocked' ? [server('task.ready')] : []),
      ]
    }
    case 'cancel':
      owns(row, who!)
      if (row.state === 'completed' || row.state === 'canceled') {
        throw conflict('task_finished', `#${row.id} is ${row.state}`)
      }
      return [by('task.canceled', { reason: cmd.reason })]
    case 'edited':
      if (row.state !== 'waiting' && row.state !== 'ready' && row.state !== 'claimed') return []
      return [by('task.blocked', { kind: 'edited', reason: EDITED_REASON })]
    case 'deleted':
      if (row.state === 'completed' || row.state === 'canceled') return []
      return [by('task.canceled', { reason: 'deleted' })]
    case 'expire':
      return lapsed(row, now) ? [server('task.expired', { epoch: row.epoch })] : []
  }
}

/**
 * A batch's own prerequisites, by index: `{ key }` refs resolved within it. A key two tasks have,
 * one no task has, a task that needs itself, and tasks that wait for each other -> 400 invalid_needs.
 */
/** task.blocked by the task's maker, right after task.created: a task created held. */
function held(id: Seq, caller: Caller, hold: Hold): Draft {
  return {
    type: 'task.blocked',
    messageId: id,
    actor: caller.actor.id,
    payload: { id: String(id), kind: hold.kind, reason: hold.reason, by: byOf(caller) },
  }
}

export function batchPlan(tasks: { key?: string; needs?: (string | { key: string })[] }[]): number[][] {
  const keys = new Map<string, number>()
  tasks.forEach((t, at) => {
    if (t.key === undefined) return
    if (keys.has(t.key))
      throw new HttpError(400, 'invalid_needs', `needs: key ${JSON.stringify(t.key)} names two tasks`)
    keys.set(t.key, at)
  })
  const inside = tasks.map((t, at) => {
    const out: number[] = []
    for (const need of t.needs ?? []) {
      if (typeof need === 'string') continue
      const other = keys.get(need.key)
      if (other === undefined) {
        throw new HttpError(
          400,
          'invalid_needs',
          `needs: no task of the batch has key ${JSON.stringify(need.key)}`,
        )
      }
      if (other === at) {
        throw new HttpError(400, 'invalid_needs', `needs: ${JSON.stringify(need.key)} is the task itself`)
      }
      if (!out.includes(other)) out.push(other)
    }
    return out
  })
  // Depth-first: 1 on the path, 2 done. Back to the path is a cycle.
  const mark = new Array<number>(tasks.length).fill(0)
  const visit = (at: number): void => {
    mark[at] = 1
    for (const next of inside[at]!) {
      if (mark[next] === 1) {
        throw new HttpError(400, 'invalid_needs', 'needs: tasks of the batch wait for each other')
      }
      if (mark[next] === 0) visit(next)
    }
    mark[at] = 2
  }
  for (let at = 0; at < tasks.length; at++) if (mark[at] === 0) visit(at)
  return inside
}

// ------------------------------------------------------------------ SQL, commands, views

interface TaskSqlRow {
  id: number
  channel: string
  state: string
  owner: string
  by_actor: string
  for_actor: string | null
  epoch: number
  claim_actor: string | null
  claim_hash: string | null
  claim_until: number | null
  blocked_kind: string | null
  blocked_reason: string | null
  result: string | null
  reason: string | null
  created_seq: number
  [key: string]: SqlStorageValue
}

export interface BatchTask {
  key?: string
  text: string
  labels: Record<string, string>
  noSync: boolean
  attachments: string[]
  needs: (string | { key: string })[]
  for?: string | null
  hold?: Hold
}

/** A task created held for a person: blocked in the write that makes it. */
export interface Hold {
  kind: string | null
  reason: string
}

export interface NewClaim {
  token: string
  tokenHash: string
  until: number
}

export interface TaskListQuery {
  channel?: { exact: string } | { subtree: string }
  state: string
  labels: LabelCond[]
  by?: string[]
  owner?: string[]
  for?: string[]
  needs?: Seq
  after?: Seq
  limit: number
  latest: boolean
}

const OPEN = "('waiting','ready','claimed','blocked')"

export class Tasks implements Reducer {
  constructor(
    private sql: SqlStorage,
    private deps: {
      readonly log: Log
      readonly messages: Messages
      readonly identity: Identity
      /** Channel rules, for making an existing thread a task. */
      readonly rules?: Rules
      /** Leases changed: the DO moves its alarm. */
      leasesChanged(): void
    },
  ) {}

  private get log() {
    return this.deps.log
  }
  private get messages() {
    return this.deps.messages
  }

  // ---- reads

  row(sql: SqlStorage, id: number): TaskRow | null {
    const r = sql.exec<TaskSqlRow>('SELECT * FROM tasks WHERE id = ?', id).toArray()[0]
    if (!r) return null
    return {
      id: r.id as Seq,
      channel: r.channel,
      state: r.state as TaskState,
      owner: r.owner as PrincipalId,
      by: r.by_actor as ActorId,
      for: r.for_actor as ActorId | null,
      needs: this.needsOf(sql, r.id),
      epoch: r.epoch,
      claim:
        r.claim_actor !== null && r.claim_until !== null
          ? { actor: r.claim_actor as ActorId, tokenHash: r.claim_hash ?? '', until: r.claim_until }
          : null,
      blocked: r.blocked_reason !== null ? { kind: r.blocked_kind, reason: r.blocked_reason } : null,
      result: r.result,
      reason: r.reason,
    }
  }

  private needsOf(sql: SqlStorage, id: number): Seq[] {
    return sql
      .exec<{ needs_id: number }>('SELECT needs_id FROM task_needs WHERE task_id = ? ORDER BY needs_id', id)
      .toArray()
      .map((r) => r.needs_id as Seq)
  }

  /** The `task` field on a root's view. Never the claim's token or its hash. */
  view(sql: SqlStorage, id: Seq): WireTask | null {
    const t = this.row(sql, id)
    if (!t) return null
    return {
      state: t.state,
      owner: t.owner,
      by: t.by,
      for: t.for,
      needs: t.needs.map(String),
      epoch: t.epoch,
      claim: t.claim ? { actor: t.claim.actor, until: iso(t.claim.until) } : null,
      blocked: t.blocked,
      result: t.result,
      reason: t.reason,
    }
  }

  /** A task the caller reads: 404 message_not_found, else 404 not_a_task. */
  private load(sql: SqlStorage, caller: Caller, id: Seq): TaskRow {
    const m = this.messages.meta(sql, id)
    if (!m || !caller.access.readable(m.channel)) {
      throw new HttpError(404, 'message_not_found', `message not found: #${id}`)
    }
    const row = m.threadId === m.id ? this.row(sql, id) : null
    if (!row) throw new HttpError(404, 'not_a_task', `#${id} isn't a task`)
    return row
  }

  private wireOf(id: Seq): WireMessage {
    return this.messages.wire(this.messages.view(this.sql, id)!)
  }

  /** Whether every task `id` waits for has completed. */
  private needsCompleted(sql: SqlStorage, id: number): boolean {
    return (
      sql
        .exec<{ n: number }>(
          `SELECT count(*) AS n FROM task_needs n LEFT JOIN tasks p ON p.id = n.needs_id
           WHERE n.task_id = ? AND (p.state IS NULL OR p.state != 'completed')`,
          id,
        )
        .one().n === 0
    )
  }

  /**
   * Prerequisites as a caller names them: each a task it reads, none canceled, not `self`, at
   * most 20. Anything else -> 400 invalid_needs. In order, without repeats.
   */
  private resolveNeeds(
    sql: SqlStorage,
    access: Access,
    refs: string[],
    self: Seq | null,
  ): { ids: Seq[]; completed: boolean } {
    const seen = new Set<Seq>()
    for (const ref of refs) {
      const id = parseMessageId(ref)
      if (id === null) throw invalidNeeds(ref, "isn't a task")
      if (id === self) throw invalidNeeds(ref, "is the task itself: it can't wait for itself")
      seen.add(id)
      if (seen.size > LIMITS.needs) throw invalid(`needs: a task waits for at most ${LIMITS.needs} tasks`)
    }
    const ids = [...seen]
    let completed = true
    for (const id of ids) {
      const t = sql
        .exec<{ channel: string; state: string }>('SELECT channel, state FROM tasks WHERE id = ?', id)
        .toArray()[0]
      if (!t || !access.readable(t.channel)) throw invalidNeeds(id, "isn't a task")
      if (t.state === 'canceled') throw invalidNeeds(id, 'was canceled: it can never complete')
      if (t.state !== 'completed') completed = false
    }
    return { ids, completed }
  }

  /**
   * Refuses prerequisites `added` to task `id` when one of them waits for `id` already, through
   * however many tasks. Follows no completed task the caller reads (all behind it completed), walks
   * at most 500 tasks, and refuses a change it would have to walk further for.
   */
  private acyclic(sql: SqlStorage, access: Access, id: Seq, added: Seq[]): void {
    const from = new Map<number, Seq>(added.map((n) => [n, n]))
    for (let level: number[] = [...added]; level.length > 0; ) {
      const next: number[] = []
      for (const at of level) {
        const t = sql
          .exec<{ channel: string; state: string }>('SELECT channel, state FROM tasks WHERE id = ?', at)
          .toArray()[0]
        if (!t || (t.state === 'completed' && access.readable(t.channel))) continue
        for (const need of this.needsOf(sql, at)) {
          if (need === id) {
            throw invalidNeeds(from.get(at)!, `waits for #${id} already: they would wait for each other`)
          }
          if (from.has(need)) continue
          from.set(need, from.get(at)!)
          next.push(need)
        }
      }
      if (from.size > LIMITS.needsWalk) {
        throw invalidNeeds(
          added[0]!,
          `has more than ${LIMITS.needsWalk} tasks behind it: too many to check that none waits for #${id}`,
        )
      }
      level = next
    }
  }

  /** task.ready for each task that waited only for `id`, which just completed. */
  private readied(tx: Tx, id: Seq): void {
    const waiting = tx.sql
      .exec<{ id: number }>(
        `SELECT t.id AS id FROM task_needs n JOIN tasks t ON t.id = n.task_id
         WHERE n.needs_id = ? AND t.state = 'waiting' ORDER BY t.id`,
        id,
      )
      .toArray()
    for (const w of waiting) {
      if (!this.needsCompleted(tx.sql, w.id)) continue
      tx.append({ type: 'task.ready', messageId: w.id as Seq, actor: null, payload: { id: String(w.id) } })
    }
  }

  private appendAll(tx: Tx, caller: Caller | null, drafts: Draft[]): void {
    if (!drafts.length) return
    if (caller && drafts.some((d) => d.actor === caller.actor.id)) {
      const seen = this.deps.identity.seen(tx, caller.actor)
      if (seen) tx.append(seen)
    }
    for (const d of drafts) tx.append(d)
  }

  // ---- commands

  /**
   * POST /tasks. `root`: a post (messages.postIn, same idempotency; an `id` a reply or a thread
   * that is no task landed with is 409 duplicate_id), or `re`, an existing thread (label there;
   * 409 already_a_task). Then task.created, task.ready when every need has completed, and
   * task.claimed when `claim` asks, or task.blocked when `hold` does, all in the one write.
   */
  create(
    caller: Caller,
    input: {
      root: PostCommand | { kind: 're'; re: Seq }
      needs: string[]
      for: string | null | undefined
      claim: NewClaim | null
      hold?: Hold | null
    },
  ): {
    task: WireMessage
    claim?: { epoch: number; token: string; until: string }
    mentions?: MentionOutcome[]
  } {
    const assigned = ownActor(caller.principal.id, input.for)
    if (input.hold && input.claim)
      throw invalid("hold: a task created held can't be claimed in the same write")
    const shape = input.hold ? 'held' : 'task'
    const made = this.log.write((tx) => {
      let id: Seq
      let mentions: MentionOutcome[] | undefined
      let channel: string
      if (input.root.kind === 're') {
        const m = this.messages.meta(tx.sql, input.root.re)
        if (!m || !caller.access.readable(m.channel)) {
          throw new HttpError(404, 'message_not_found', `message not found: #${input.root.re}`)
        }
        if (!caller.access.can('label', m.channel)) {
          throw new HttpError(403, 'forbidden', `making a task in ${m.channel} needs label`)
        }
        if (m.threadId !== m.id) {
          throw invalid(`#${m.id} is a reply: a task is a thread, so name its root, #${m.threadId}`)
        }
        if (m.deleted) throw new HttpError(400, 'message_deleted', `#${m.id} is deleted`)
        if (this.row(tx.sql, m.id)) throw new HttpError(409, 'already_a_task', `#${m.id} is a task already`)
        this.deps.rules?.checkTask(tx.sql, m.channel, shape)
        id = m.id
        channel = m.channel
      } else {
        if (input.root.kind !== 'root') throw invalid('a task is a new thread or an existing one')
        channel = input.root.channel
        if (input.claim && !caller.access.can('label', channel)) {
          throw new HttpError(403, 'forbidden', `claiming a task in ${channel} needs label`)
        }
        const posted = this.messages.postIn(tx, caller, { ...input.root, shape })
        if (posted.existing) {
          if (!this.row(tx.sql, posted.id)) {
            throw new HttpError(
              409,
              'duplicate_id',
              `id ${JSON.stringify(input.root.clientId)} was already used for a post that is no task: pick a new one`,
            )
          }
          return { id: posted.id, claim: null }
        }
        id = posted.id
        mentions = posted.mentions
      }
      const needs = this.resolveNeeds(
        tx.sql,
        caller.access,
        input.needs,
        input.root.kind === 're' ? id : null,
      )
      const waits = needs.ids.length > 0 && !needs.completed
      if (input.claim && waits) {
        throw conflict(
          'task_waiting',
          `the task would wait for ${needs.ids.map((n) => `#${n}`).join(', ')}: nothing was made`,
        )
      }
      if (input.claim && assigned !== null && assigned !== caller.actor.id) {
        throw conflict('task_assigned', `the task would be assigned to ${assigned}: nothing was made`)
      }
      const drafts: Draft[] = [
        {
          type: 'task.created',
          messageId: id,
          actor: caller.actor.id,
          payload: { id: String(id), needs: needs.ids.map(String), for: assigned, by: byOf(caller) },
        },
      ]
      if (needs.ids.length > 0 && !waits) {
        drafts.push({ type: 'task.ready', messageId: id, actor: null, payload: { id: String(id) } })
      }
      if (input.hold) drafts.push(held(id, caller, input.hold))
      if (input.claim) {
        drafts.push({
          type: 'task.claimed',
          messageId: id,
          actor: caller.actor.id,
          payload: { id: String(id), epoch: 1, until: iso(input.claim.until), by: byOf(caller) },
          private: { tokenHash: input.claim.tokenHash },
        })
      }
      this.appendAll(tx, caller, drafts)
      return { id, claim: input.claim, mentions, channel }
    })
    if (made.claim) this.deps.leasesChanged()
    return {
      task: this.wireOf(made.id),
      ...(made.claim ? { claim: { epoch: 1, token: made.claim.token, until: iso(made.claim.until) } } : {}),
      ...('mentions' in made && made.mentions ? { mentions: made.mentions } : {}),
    }
  }

  /**
   * POST /tasks/batch: 1-100 new threads in one channel, each a task, in one write. `{ key }`
   * refs resolve within the batch. `id`: the same principal and digest answer the tasks it made,
   * as they are now; another digest is 409 duplicate_id.
   */
  createBatch(
    caller: Caller,
    channel: string,
    tasks: BatchTask[],
    id: string | undefined,
    digest: string,
  ): { tasks: WireMessage[] } {
    if (tasks.length > LIMITS.batch) {
      throw new HttpError(
        400,
        'batch_too_large',
        `a batch is at most ${LIMITS.batch} tasks: send it in parts`,
      )
    }
    const inside = batchPlan(tasks)
    const assigned = tasks.map((t) => ownActor(caller.principal.id, t.for))
    let replay = false
    const ids = this.log.write((tx) => {
      if (id !== undefined) {
        const prior = this.batchRow(tx.sql, caller.principal.id, id)
        if (prior) {
          replay = true
          if (prior.digest !== digest) {
            throw new HttpError(
              409,
              'duplicate_id',
              `batch id ${JSON.stringify(id)} was used for another batch`,
            )
          }
          if (!caller.access.can('post', channel)) {
            throw new HttpError(403, 'forbidden', `this token can't post in ${channel}`)
          }
          return JSON.parse(prior.task_ids) as Seq[]
        }
      }
      const outside = tasks.map((t) =>
        this.resolveNeeds(
          tx.sql,
          caller.access,
          t.needs.filter((n): n is string => typeof n === 'string'),
          null,
        ),
      )
      const roots: Seq[] = []
      tasks.forEach((t, at) => {
        try {
          const posted = this.messages.postIn(tx, caller, {
            kind: 'root',
            channel,
            text: t.text,
            labels: t.labels,
            attachments: t.attachments,
            noSync: t.noSync,
            shape: t.hold ? 'held' : 'task',
          })
          roots.push(posted.id)
        } catch (error) {
          // Which item a refused block or rule is about.
          if (error instanceof HttpError && error.status === 400) {
            throw new HttpError(400, error.code, `tasks.${at}: ${error.message}`, error.hint, error.extra)
          }
          throw error
        }
      })
      const drafts: Draft[] = []
      tasks.forEach((_, at) => {
        const root = roots[at]!
        const waitsFor = [...outside[at]!.ids]
        for (const other of inside[at]!) if (!waitsFor.includes(roots[other]!)) waitsFor.push(roots[other]!)
        if (waitsFor.length > LIMITS.needs) {
          throw invalid(`tasks.${at}.needs: a task waits for at most ${LIMITS.needs} tasks`)
        }
        drafts.push({
          type: 'task.created',
          messageId: root,
          actor: caller.actor.id,
          payload: { id: String(root), needs: waitsFor.map(String), for: assigned[at], by: byOf(caller) },
        })
        if (outside[at]!.ids.length > 0 && outside[at]!.completed && inside[at]!.length === 0) {
          drafts.push({ type: 'task.ready', messageId: root, actor: null, payload: { id: String(root) } })
        }
        const hold = tasks[at]!.hold
        if (hold) drafts.push(held(root, caller, hold))
      })
      for (const d of drafts) tx.append(d)
      if (id !== undefined) {
        tx.sql.exec(
          'INSERT INTO task_batches (principal, id, digest, task_ids) VALUES (?, ?, ?, ?)',
          caller.principal.id,
          id,
          digest,
          JSON.stringify(roots),
        )
      }
      return roots
    })
    return { tasks: replay ? this.visible(caller, ids) : ids.map((t) => this.wireOf(t)) }
  }

  private batchRow(
    sql: SqlStorage,
    principal: string,
    id: string,
  ): { digest: string; task_ids: string } | null {
    return (
      sql
        .exec<{ digest: string; task_ids: string }>(
          'SELECT digest, task_ids FROM task_batches WHERE principal = ? AND id = ?',
          principal,
          id,
        )
        .toArray()[0] ?? null
    )
  }

  /** GET /tasks/batch/:id */
  batch(caller: Caller, id: string, request?: string): { tasks: WireMessage[] } {
    const prior = this.batchRow(this.sql, caller.principal.id, id)
    if (!prior) throw new HttpError(404, 'batch_not_found', `you made no batch under ${JSON.stringify(id)}`)
    if (request !== undefined && request !== prior.digest) {
      throw new HttpError(409, 'duplicate_id', `batch id ${JSON.stringify(id)} was used for another batch`)
    }
    return { tasks: this.visible(caller, JSON.parse(prior.task_ids) as Seq[]) }
  }

  /** A batch's roots the caller reads now, as GET /tasks shows them: deleted ones drop out. */
  private visible(caller: Caller, ids: Seq[]): WireMessage[] {
    return ids
      .filter((t) => {
        const m = this.messages.meta(this.sql, t)
        return m !== null && !m.deleted && caller.access.readable(m.channel)
      })
      .map((t) => this.wireOf(t))
  }

  /** One command on one task, in one write. `after` runs inside it once the events are in. */
  private run(
    caller: Caller,
    id: Seq,
    make: (tx: Tx, row: TaskRow) => TaskCommand,
    after?: (tx: Tx) => void,
  ) {
    this.log.write((tx) => {
      const row = this.load(tx.sql, caller, id)
      const drafts = transition(row, make(tx, row), whoOf(caller, row.channel), tx.now)
      this.appendAll(tx, caller, drafts)
      if (drafts.length) after?.(tx)
    })
    this.deps.leasesChanged()
    return { task: this.wireOf(id) }
  }

  /**
   * POST /tasks/:id/claim. With the token of the claim that holds it now, it answers that claim
   * as it is and appends nothing.
   */
  claim(caller: Caller, id: Seq, claim: NewClaim): { task: WireMessage; claim: object } {
    const got = this.log.write((tx) => {
      const row = this.load(tx.sql, caller, id)
      const who = whoOf(caller, row.channel)
      if (row.claim && row.claim.tokenHash === claim.tokenHash && !lapsed(row, tx.now) && who.label) {
        return { epoch: row.epoch, until: row.claim.until }
      }
      this.appendAll(
        tx,
        caller,
        transition(row, { kind: 'claim', tokenHash: claim.tokenHash, until: claim.until }, who, tx.now),
      )
      return { epoch: row.epoch + 1, until: claim.until }
    })
    this.deps.leasesChanged()
    return { task: this.wireOf(id), claim: { epoch: got.epoch, token: claim.token, until: iso(got.until) } }
  }

  renew(caller: Caller, id: Seq, proof: Proof, until: number): { task: WireMessage; until: string } {
    return { ...this.run(caller, id, () => ({ kind: 'renew', proof, until })), until: iso(until) }
  }

  release(caller: Caller, id: Seq, proof: Proof) {
    return this.run(caller, id, () => ({ kind: 'release', proof }))
  }

  complete(caller: Caller, id: Seq, proof: Proof, result: string | null) {
    return this.run(
      caller,
      id,
      () => ({ kind: 'complete', proof, result }),
      (tx) => this.readied(tx, id),
    )
  }

  fail(caller: Caller, id: Seq, proof: Proof, reason: string) {
    return this.run(caller, id, () => ({ kind: 'fail', proof, reason }))
  }

  block(caller: Caller, id: Seq, reason: string, kind: string | null, proof?: Proof) {
    return this.run(caller, id, () => ({
      kind: 'block',
      reason,
      blockKind: kind,
      ...(proof ? { proof } : {}),
    }))
  }

  unblock(caller: Caller, id: Seq) {
    return this.run(caller, id, (tx) => ({
      kind: 'unblock',
      needsCompleted: () => this.needsCompleted(tx.sql, id),
    }))
  }

  reopen(caller: Caller, id: Seq) {
    return this.run(caller, id, () => ({ kind: 'reopen' }))
  }

  cancel(caller: Caller, id: Seq, reason: string) {
    return this.run(caller, id, () => ({ kind: 'cancel', reason }))
  }

  assign(caller: Caller, id: Seq, actor: string | null) {
    return this.run(caller, id, () => ({ kind: 'assign', for: actor }))
  }

  setNeeds(caller: Caller, id: Seq, refs: string[]) {
    return this.run(caller, id, (tx) => ({
      kind: 'needs',
      resolve: () => this.resolveNeeds(tx.sql, caller.access, refs, id),
      acyclic: (added) => this.acyclic(tx.sql, caller.access, id, added),
    }))
  }

  /**
   * POST /tasks/claim (its `wait` is the Worker's). Ready tasks in a channel or subtree that the
   * caller may label, with every label asked for: the oldest assigned to this actor first, then
   * the oldest unassigned one its principal owns, or an owner `from` names by ID.
   */
  claimNext(
    caller: Caller,
    q: { channel: string; label: Record<string, string>; from: string[]; claim: NewClaim },
  ): { task: WireMessage | null; claim?: object; cursor: string } {
    const subtree = q.channel.endsWith('/')
    const path = subtree ? q.channel.slice(0, -1) : q.channel
    const access = caller.access
    if (!subtree && !access.can('label', path)) {
      throw new HttpError(403, 'forbidden', `claiming a task in ${path} needs label`)
    }
    if (subtree && !access.anywhere('label')) {
      throw new HttpError(403, 'forbidden', "this token can't label anywhere, so it can't claim a task")
    }
    if (q.from.length > LIMITS.fromOwners) {
      throw invalid(`from: a claim takes tasks from at most ${LIMITS.fromOwners} owners`)
    }
    const owners = new Set<string>([caller.principal.id])
    for (const value of q.from) {
      if (!/^[^\s:]+:\S+$/.test(value)) {
        throw new HttpError(
          400,
          'invalid_from',
          `from: ${value} is a handle, which several can share: name the owner by ID`,
        )
      }
      owners.add(value)
    }
    const got = this.log.write((tx) => {
      const can = access.sqlCan('label', 't.channel')
      const where = [can.sql, `(t.state = 'ready' OR (t.state = 'claimed' AND t.claim_until <= ?))`]
      const params: (string | number)[] = [...can.params, tx.now]
      if (subtree) {
        where.push('(t.channel = ? OR (t.channel > ? AND t.channel < ?))')
        params.push(path, `${path}/`, `${path}0`)
      } else {
        where.push('t.channel = ?')
        params.push(path)
      }
      for (const [key, value] of Object.entries(q.label)) {
        where.push('EXISTS (SELECT 1 FROM labels l WHERE l.message_id = t.id AND l.key = ? AND l.value = ?)')
        params.push(key, value)
      }
      const pick = (extra: string, more: (string | number)[]) =>
        tx.sql
          .exec<{ id: number }>(
            `SELECT t.id AS id FROM tasks t WHERE ${where.join(' AND ')} AND ${extra} ORDER BY t.id LIMIT 1`,
            ...params,
            ...more,
          )
          .toArray()[0]
      const ownerList = [...owners]
      const found =
        pick('t.for_actor = ? AND t.owner = ?', [caller.actor.id, caller.principal.id]) ??
        pick(`t.for_actor IS NULL AND t.owner IN (${ownerList.map(() => '?').join(',')})`, ownerList)
      if (!found) return null
      const row = this.row(tx.sql, found.id)!
      this.appendAll(
        tx,
        caller,
        transition(
          row,
          { kind: 'claim', tokenHash: q.claim.tokenHash, until: q.claim.until },
          whoOf(caller, row.channel),
          tx.now,
        ),
      )
      return { id: row.id, epoch: row.epoch + 1 }
    })
    const cursor = String(this.log.head())
    if (!got) return { task: null, cursor }
    this.deps.leasesChanged()
    return {
      task: this.wireOf(got.id),
      claim: { epoch: got.epoch, token: q.claim.token, until: iso(q.claim.until) },
      cursor,
    }
  }

  /** GET /tasks: thread summaries, oldest first, or with `latest` the last active, latest last. */
  list(caller: Caller, q: TaskListQuery): { tasks: object[]; cursor: string } {
    const now = Date.now()
    const readable = caller.access.sqlReadable('t.channel')
    const where = [readable.sql, 'm.deleted_at IS NULL']
    const params: (string | number)[] = [...readable.params]
    if (q.channel) {
      if ('exact' in q.channel) {
        where.push('t.channel = ?')
        params.push(q.channel.exact)
      } else {
        where.push('(t.channel = ? OR (t.channel > ? AND t.channel < ?))')
        params.push(q.channel.subtree, `${q.channel.subtree}/`, `${q.channel.subtree}0`)
      }
    }
    switch (q.state) {
      case 'all':
        break
      case 'open':
        where.push(`t.state IN ${OPEN}`)
        break
      case 'ready':
        where.push("(t.state = 'ready' OR (t.state = 'claimed' AND t.claim_until <= ?))")
        params.push(now)
        break
      case 'claimed':
        where.push("t.state = 'claimed' AND t.claim_until > ?")
        params.push(now)
        break
      default:
        where.push('t.state = ?')
        params.push(q.state)
    }
    for (const cond of q.labels) {
      const values = cond.values ? ` AND l.value IN (${cond.values.map(() => '?').join(',')})` : ''
      where.push(`EXISTS (SELECT 1 FROM labels l WHERE l.message_id = t.id AND l.key = ?${values})`)
      params.push(cond.key, ...(cond.values ?? []))
    }
    const among = (column: string, values: string[] | undefined) => {
      if (values === undefined) return
      where.push(values.length ? `${column} IN (${values.map(() => '?').join(',')})` : '0')
      params.push(...values)
    }
    among('m.author', q.by)
    among('t.owner', q.owner)
    among('t.for_actor', q.for)
    if (q.needs !== undefined) {
      where.push('EXISTS (SELECT 1 FROM task_needs n WHERE n.task_id = t.id AND n.needs_id = ?)')
      params.push(q.needs)
    }
    if (q.after !== undefined) {
      where.push('t.id > ?')
      params.push(q.after)
    }
    const order = q.latest ? 'ORDER BY th.last_seq DESC, t.id DESC' : 'ORDER BY t.id'
    let ids = this.sql
      .exec<{ id: number }>(
        `SELECT t.id AS id FROM tasks t JOIN messages m ON m.id = t.id JOIN threads th ON th.root_id = t.id
         WHERE ${where.join(' AND ')} ${order} LIMIT ?`,
        ...params,
        q.limit,
      )
      .toArray()
      .map((r) => r.id as Seq)
    if (q.latest) ids = ids.reverse()
    const full = !q.latest && ids.length === q.limit
    return {
      tasks: ids.map((id) => this.messages.summary(id)),
      cursor: String(full ? ids[ids.length - 1] : this.log.head()),
    }
  }

  // ---- the alarm

  /** task.expired for every claim whose lease ran out. */
  expire(now: number): void {
    const due = this.sql
      .exec<{ id: number }>(
        "SELECT id FROM tasks WHERE state = 'claimed' AND claim_until <= ? ORDER BY id",
        now,
      )
      .toArray()
    if (!due.length) return
    this.log.write((tx) => {
      for (const d of due) {
        const row = this.row(tx.sql, d.id)
        if (row) for (const draft of transition(row, { kind: 'expire' }, null, now)) tx.append(draft)
      }
    })
  }

  /** The earliest lease end among claimed tasks, for the alarm. */
  nextExpiry(): number | null {
    return this.sql
      .exec<{ at: number | null }>("SELECT min(claim_until) AS at FROM tasks WHERE state = 'claimed'")
      .one().at
  }

  // ---- hooks messages.ts calls inside its writes

  /** An edit of a task's root by anyone but its owner holds the task (kind edited), ending any claim. */
  onRootEdited(tx: Tx, id: Seq, editor: Caller): void {
    const row = this.row(tx.sql, id)
    if (!row) return
    const who = whoOf(editor, row.channel)
    if (ownedBy(row, who)) return
    for (const d of transition(row, { kind: 'edited' }, who, tx.now)) tx.append(d)
  }

  /** Deleting a task's root cancels it with reason `deleted`, unless it completed. Before the delete. */
  onRootDeleted(tx: Tx, id: Seq, deleter: Caller): void {
    const row = this.row(tx.sql, id)
    if (!row) return
    for (const d of transition(row, { kind: 'deleted' }, whoOf(deleter, row.channel), tx.now)) tx.append(d)
  }

  // ---- reducer

  apply(tx: Tx, seq: Seq, _at: number, draft: Draft): void {
    if (!draft.type.startsWith('task.')) return
    const sql = tx.sql
    const p = draft.payload as Record<string, any>
    const id = draft.messageId!
    const set = (assignments: string, ...values: SqlStorageValue[]) =>
      sql.exec(`UPDATE tasks SET ${assignments} WHERE id = ?`, ...values, id)
    const needsCount = () =>
      sql.exec<{ n: number }>('SELECT count(*) AS n FROM task_needs WHERE task_id = ?', id).one().n
    const noClaim = 'claim_actor = NULL, claim_hash = NULL, claim_until = NULL'
    switch (draft.type) {
      case 'task.created': {
        const channel = sql
          .exec<{ channel: string }>('SELECT channel FROM messages WHERE id = ?', id)
          .one().channel
        const needs = (p.needs as string[]).map(Number)
        sql.exec(
          `INSERT INTO tasks (id, channel, state, owner, by_actor, for_actor, epoch, created_seq)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          id,
          channel,
          needs.length ? 'waiting' : 'ready',
          p.by.principal,
          p.by.actor,
          p.for ?? null,
          seq,
        )
        for (const n of needs)
          sql.exec('INSERT OR IGNORE INTO task_needs (task_id, needs_id) VALUES (?, ?)', id, n)
        break
      }
      case 'task.assigned':
        set('for_actor = ?', p.for ?? null)
        break
      case 'task.needs_changed': {
        sql.exec('DELETE FROM task_needs WHERE task_id = ?', id)
        const needs = (p.needs as string[]).map(Number)
        for (const n of needs)
          sql.exec('INSERT OR IGNORE INTO task_needs (task_id, needs_id) VALUES (?, ?)', id, n)
        set(`state = CASE WHEN state = 'blocked' THEN state ELSE ? END`, needs.length ? 'waiting' : 'ready')
        break
      }
      case 'task.ready':
        set(`state = CASE WHEN state = 'waiting' THEN 'ready' ELSE state END`)
        break
      case 'task.claimed':
        set(
          "state = 'claimed', epoch = ?, claim_actor = ?, claim_hash = ?, claim_until = ?",
          p.epoch,
          p.by.actor,
          (draft.private?.tokenHash as string | undefined) ?? null,
          Date.parse(p.until),
        )
        break
      case 'task.renewed':
        set('claim_until = ?', Date.parse(p.until))
        break
      case 'task.released':
      case 'task.expired':
        set(`state = 'ready', ${noClaim}`)
        break
      case 'task.completed':
        set(`state = 'completed', ${noClaim}, result = ?`, p.result ?? null)
        break
      case 'task.failed':
        set(`state = 'failed', ${noClaim}, reason = ?`, p.reason)
        break
      case 'task.blocked':
        set(`state = 'blocked', ${noClaim}, blocked_kind = ?, blocked_reason = ?`, p.kind ?? null, p.reason)
        break
      case 'task.unblocked':
        set('state = ?, blocked_kind = NULL, blocked_reason = NULL', needsCount() ? 'waiting' : 'ready')
        break
      case 'task.canceled':
        set(
          `state = 'canceled', ${noClaim}, blocked_kind = NULL, blocked_reason = NULL, reason = ?`,
          p.reason,
        )
        break
      case 'task.reopened':
        set("state = 'ready', reason = NULL")
        break
    }
    const state = sql.exec<{ state: string }>('SELECT state FROM tasks WHERE id = ?', id).toArray()[0]?.state
    const live = sql
      .exec<{ d: number | null }>('SELECT deleted_at AS d FROM messages WHERE id = ?', id)
      .toArray()[0]
    if (state && live && live.d === null) {
      sql.exec(
        `INSERT INTO labels (message_id, key, value) VALUES (?, 'board.task', ?)
         ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value`,
        id,
        state,
      )
    }
  }
}
