/**
 * The protocol's route table, inside the DO. One row per route: how to parse its input
 * (zod, strict: an unknown key is 400 invalid_request) and which module method answers it.
 *
 * Request flow: Worker forward -> BoardDO.fetch -> handle():
 *   board exists (404 board_not_found) -> match route (404 not_found) -> authenticate (401/400)
 *   -> parse (400) -> run -> JSON
 * HttpError -> { error: { code, message, hint? } } with its status; anything else -> 500 internal, logged.
 * Every read answer carries `cursor` = log head at read time (modules add it).
 *
 * Routes the board doesn't keep answer the protocol's own "not kept here" codes (ADR 0005), so
 * `vb conformance` skips their checks instead of failing them.
 */

import { canonical } from '@vercel/board/schemas'
import { z } from 'zod'
import {
  BATCH_BODY_MAX,
  errorResponse,
  HttpError,
  JSON_BODY_MAX,
  readTextCapped,
  type WireEvent,
} from '../protocol/wire'
import { isChannel } from './access'
import { type Authenticator, type Caller, sha256Hex } from './auth'
import type { Board } from './do'
import { noDirectUploads } from './files'
import {
  type Filter,
  LABEL_KEY,
  matchEvent,
  parseFilter,
  parseOlder,
  type ResolvedFilter,
  resolve,
} from './filters'
import { type Committed, parseCursor, parseMessageId, type Seq } from './log'
import { MAX_LABELS_PER_WRITE } from './messages'
import { parseTiming } from './schedules'
import { type BatchTask, leaseMs, type NewClaim, type Proof } from './tasks'
import { ownWatchers, PULL_LIMIT_DEFAULT, PULL_LIMIT_MAX, PULL_WAIT_MAX_S } from './watchers'

export interface Ctx {
  board: Board
  caller: Caller
  params: Record<string, string>
  query: URLSearchParams
  request: Request
}

export interface Route {
  method: 'GET' | 'POST' | 'PATCH'
  /** Path under the mount with :params. */
  path: string
  /** operationId in openapi.json, as the protocol names it. */
  op: string
  body?: z.ZodType
  /** The most its body may hold, in bytes. JSON_BODY_MAX unless set. */
  bodyMax?: number
  run(ctx: Ctx, body: any): unknown
  /** 201 for creates. */
  status?: number
  /** Answered without a token (webhooks, wake). */
  open?: true
}

const channelPath = z
  .string()
  .max(2048)
  .refine(isChannel, 'a channel is lowercase segments of a-z, 0-9, _ and -, joined by /')
const labelKey = z.string().max(64).regex(LABEL_KEY, 'a label key is [a-z0-9][a-z0-9_.-]*')

/**
 * `record`, refused outright past `max` keys. zod parses every key of a record, and collects an
 * issue for each bad one, before any later check can count them: half a million keys held the
 * DO for most of a second, and enough bad ones overflowed the stack. This counts first.
 */
function fewKeys<T extends z.ZodType>(record: T, max: number, what: string) {
  return z
    .unknown()
    .refine((v) => keyCount(v, max) <= max, `at most ${max} ${what}`)
    .pipe(record)
}

/** Own enumerable keys of an object, counting no further than one past `stop`. */
function keyCount(v: unknown, stop: number): number {
  if (typeof v !== 'object' || v === null) return 0
  let n = 0
  for (const _key in v) if (++n > stop) break
  return n
}

const labels = fewKeys(z.record(labelKey, z.string().max(256)), MAX_LABELS_PER_WRITE, 'labels in one write')

const PostBody = z.strictObject({
  channel: channelPath.optional(),
  re: z.string().min(1).max(128).optional(),
  text: z.string().default(''),
  labels: labels.optional(),
  noSync: z.boolean().optional(),
  sync: z
    .array(
      z.union([
        z.string().min(3).max(300),
        z.strictObject({ target: z.string().min(3).max(300), kind: z.enum(['channel', 'thread']) }),
      ]),
    )
    .max(10)
    .optional(),
  id: z.string().min(1).max(200).optional(),
  attachments: z.array(z.string()).max(10).optional(),
  after: z.string().min(1).max(128).optional(),
})

const EditBody = z.strictObject({ text: z.string(), revision: z.number().int().optional() })
const DeleteBody = z.strictObject({ revision: z.number().int().optional() })
const ReactBody = z.strictObject({ emoji: z.string().min(1).max(64), remove: z.boolean().optional() })
const LabelBody = z
  .strictObject({
    set: labels.optional(),
    unset: z.array(labelKey).max(64).optional(),
    if: fewKeys(z.record(z.string().max(64), z.string().max(256).nullable()), 16, 'labels').optional(),
  })
  .refine((b) => Object.keys(b.set ?? {}).length > 0 || (b.unset?.length ?? 0) > 0, 'needs set or unset')
const ChannelBody = z.strictObject({ path: channelPath })

const invalid = (message: string) => new HttpError(400, 'invalid_request', message)

/** Only these query keys, else 400. */
function onlyKeys(q: URLSearchParams, allowed: string[]): void {
  for (const key of q.keys())
    if (!allowed.includes(key)) throw invalid(`${key}: not a query this route takes`)
}

function intParam(q: URLSearchParams, name: string, min: number, max: number): number | null {
  const raw = q.get(name)
  if (raw === null) return null
  if (!/^\d+$/.test(raw)) throw invalid(`${name}: a whole number from ${min} to ${max}`)
  const n = Number(raw)
  if (n < min || n > max) throw invalid(`${name}: a whole number from ${min} to ${max}`)
  return n
}

function messageId(raw: string): Seq {
  const id = parseMessageId(raw)
  if (id === null) throw new HttpError(404, 'message_not_found', `message not found: ${raw}`)
  return id
}

export function resolveFilter(board: Board, f: Filter, me: string): ResolvedFilter {
  const resolved = resolve(f, me, (v) => board.identity.resolveHandle(v))
  if (resolved.re !== undefined) resolved.re = board.messages.threadOf(resolved.re) ?? resolved.re
  return resolved
}

/** GET /events and the live socket share one query: the filters, after, all, wait, last. */
export function eventsQuery(ctx: Ctx): {
  filter: Filter
  resolved: ResolvedFilter
  all: boolean
  after: Seq
  last: number | null
} {
  const { board, caller, query: q, request } = ctx
  const filter = parseFilter(q)
  const all = q.get('all')
  if (all !== null && !['0', '1', 'true', 'false'].includes(all)) throw invalid('all: true, false, 1, or 0')
  const wait = q.get('wait')
  if (wait !== null && !(Number.isFinite(Number(wait)) && Number(wait) >= 0 && Number(wait) <= 300)) {
    throw invalid('wait: seconds, at most 300')
  }
  let last = intParam(q, 'last', 1, 100)
  if (last !== null && (q.has('after') || (wait !== null && Number(wait) > 0))) {
    throw invalid('last: takes no after or wait')
  }
  // An EventSource reconnects with the URL it opened (`last` included) plus Last-Event-ID:
  // resume from that cursor, as the reference does, instead of replaying the newest N.
  const lastEventId = q.has('after') ? null : request.headers.get('last-event-id')
  if (lastEventId !== null) last = null
  const head = board.log.head()
  const raw = q.get('after') ?? lastEventId
  const after = raw === null ? head : parseCursor(raw, head, q.has('after') ? 'after' : 'Last-Event-ID')
  return {
    filter,
    resolved: resolveFilter(board, filter, caller.actor.id),
    all: all === '1' || all === 'true',
    after,
    last,
  }
}

function events(ctx: Ctx): { events: WireEvent[]; cursor: string } {
  const { board, caller } = ctx
  const { resolved, all, after, last } = eventsQuery(ctx)
  const match = (c: Committed) => matchEvent(resolved, all, caller.access, c)
  if (last !== null) {
    const { events, cursor } = board.latest(last, match)
    return { events, cursor: String(cursor) }
  }
  const { events, cursor } = board.log.read(after, match, 200)
  return { events: events.map((c) => board.render(c)), cursor: String(cursor) }
}

function live(ctx: Ctx): Response {
  if ((ctx.request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
    throw new HttpError(426, 'invalid_request', 'the live feed is a WebSocket: send Upgrade: websocket')
  }
  const mode = ctx.query.get('mode')
  if (mode === 'matches') {
    // A held GET /watchers/matches: refused as the pull itself would be.
    ownWatchers(ctx.caller)
    const owner = ctx.caller.principal.id
    if (!ctx.board.watchers.hasRegistration(owner)) {
      throw new HttpError(404, 'no_registration', 'this token has no watchers registered here')
    }
    return ctx.board.feed.parkMatches(ctx.caller, ctx.board.watchers.ready(owner, Date.now()))
  }
  if (mode !== 'sse' && mode !== 'poll' && mode !== 'app') throw invalid('mode: sse, poll, matches, or app')
  const q = new URLSearchParams(ctx.query)
  q.delete('mode')
  const { filter, resolved, all, after, last } = eventsQuery({ ...ctx, query: q })
  return ctx.board.feed.open(ctx.caller, filter, resolved, { all, after, last, mode })
}

function me(caller: Caller): object {
  const { actor, principal } = caller
  return {
    actor: actor.id,
    principal: principal.id,
    kind: actor.kind,
    handle: actor.handle,
    name: actor.name,
    avatar: actor.avatar,
    profile: actor.profile,
    expiresAt: principal.expiresAt === null ? null : new Date(principal.expiresAt).toISOString(),
    can: caller.access.summary(),
  }
}

const refuse =
  (status: number, code: ConstructorParameters<typeof HttpError>[1], message: string) => (): never => {
    throw new HttpError(status, code, message)
  }
const NO_GRANTS = refuse(
  501,
  'no_grants',
  "open-board keeps no grants: each token's principal has a can map, set by an admin (POST /api/admin/people/:handle)",
)
const NO_SYNC = refuse(403, 'forbidden', 'this board runs no sync, so no token may keep its records')
const NOT_SYNCED = refuse(404, 'not_synced_here', 'this board runs no sync entries')

/**
 * POST /grants and /grants/batch: refused with 403 where the caller lacks `manage` at a pattern
 * or under it (as a narrowed caller does), else 501. The refusal comes first, as on a board
 * that keeps grants.
 */
function grantWrite(ctx: Ctx, body: unknown): never {
  const b = (body ?? {}) as { can?: unknown; grants?: { can?: unknown }[] }
  const cans = Array.isArray(b.grants) ? b.grants.map((g) => g?.can) : [b.can]
  for (const can of cans) {
    if (!can || typeof can !== 'object') continue
    for (const pattern of Object.keys(can)) {
      if (!ctx.caller.access.under('manage', pattern)) {
        throw new HttpError(403, 'forbidden', `a grant on ${pattern} needs manage there and under it`)
      }
    }
  }
  return NO_GRANTS()
}

/** A route that names a message: 404 unless the caller reads it. */
function readableMessage(ctx: Ctx): void {
  const id = messageId(ctx.params.id!)
  ctx.board.messages.thread(ctx.caller, id, null, 0)
}

// ---------------------------------------------------------------- tasks

const Ref = z.string().min(1).max(128)
const ActorRef = z.string().min(1).max(256)
const Note = z
  .string()
  .max(1000, 'at most 1,000 characters')
  .refine((t) => t.trim().length > 0, 'it is empty')
const HoldKind = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/, 'a kind is up to 64 lowercase letters, numbers, and _.-')
  .refine((k) => k !== 'edited', "edited is the board's own kind, for a root someone else edited")
/** A task created held for a person: the kind and reason POST /tasks/:id/block takes. */
const Hold = z.strictObject({ kind: HoldKind.optional(), reason: Note })
const ClaimToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'a claim token is 32 bytes in base64url')
const AttachmentIds = z.array(z.string().min(1).max(64)).max(10)
/** Entries a `needs` list may send. The task's own cap (20, after repeats go) is in tasks.ts. */
const NEEDS_SENT_MAX = 100
const needsList = <T extends z.ZodType>(item: T) =>
  z.array(item).max(NEEDS_SENT_MAX, `at most ${NEEDS_SENT_MAX} entries`)
const Claimed = { epoch: z.number().int().positive(), token: z.string().min(1).max(128) }

const CreateTaskBody = z
  .strictObject({
    channel: channelPath.optional(),
    re: Ref.optional(),
    text: z.string().optional(),
    labels: labels.optional(),
    noSync: z.boolean().optional(),
    attachments: AttachmentIds.optional(),
    needs: needsList(Ref).optional(),
    for: ActorRef.nullable().optional(),
    claim: z.boolean().optional(),
    lease: z.number().optional(),
    token: ClaimToken.optional(),
    id: z.string().min(1).max(200).optional(),
    hold: Hold.optional(),
  })
  .refine((b) => (b.channel === undefined) !== (b.re === undefined), 'a task needs channel and text, or re')
  .refine((b) => b.hold === undefined || b.claim !== true, {
    message: "a task created held can't be claimed in the same write: drop claim or hold",
    path: ['hold'],
  })
  .refine(
    (b) => b.channel === undefined || (b.text ?? '').trim().length > 0 || (b.attachments?.length ?? 0) > 0,
    { message: 'message text is empty', path: ['text'] },
  )
  .refine(
    (b) =>
      b.re === undefined ||
      (b.text === undefined &&
        b.labels === undefined &&
        b.noSync === undefined &&
        b.attachments === undefined &&
        b.id === undefined),
    "text, labels, noSync, attachments, and id are a new thread's: re makes a task of a thread as it is",
  )
  .refine((b) => b.lease === undefined || b.claim === true, {
    message: 'lease goes with claim',
    path: ['lease'],
  })
  .refine((b) => b.token === undefined || b.claim === true, {
    message: 'token goes with claim',
    path: ['token'],
  })

const BatchTaskBody = z
  .strictObject({
    key: z.string().min(1).max(64).optional(),
    text: z.string(),
    labels: labels.optional(),
    noSync: z.boolean().optional(),
    attachments: AttachmentIds.optional(),
    needs: needsList(z.union([Ref, z.strictObject({ key: z.string().min(1).max(64) })])).optional(),
    for: ActorRef.nullable().optional(),
    hold: Hold.optional(),
  })
  .refine((t) => t.text.trim().length > 0 || (t.attachments?.length ?? 0) > 0, {
    message: 'message text is empty',
    path: ['text'],
  })
const CreateTasksBody = z.strictObject({
  channel: channelPath,
  tasks: z.array(z.unknown()).min(1),
  id: z.string().min(1).max(200).optional(),
  request: z.string().min(1).max(64).optional(),
})
const ClaimTaskBody = z.strictObject({ lease: z.number().optional(), token: ClaimToken.optional() })
const ClaimReadyBody = z.strictObject({
  channel: z
    .string()
    .max(2048)
    .regex(
      /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\/?$/,
      'name a channel, or a channel and its subtree (work/)',
    ),
  label: labels.optional(),
  from: z.array(z.string().min(1).max(256)).optional(),
  lease: z.number().optional(),
  wait: z.number().min(0).max(300).optional(),
  token: ClaimToken.optional(),
})
const RenewBody = z.strictObject({ ...Claimed, lease: z.number().optional() })
const ReleaseBody = z.strictObject(Claimed)
const CompleteBody = z.strictObject({ ...Claimed, result: Note.optional() })
const FailBody = z.strictObject({ ...Claimed, reason: Note })
const BlockBody = z
  .strictObject({
    reason: Note,
    kind: HoldKind.optional(),
    epoch: Claimed.epoch.optional(),
    token: Claimed.token.optional(),
  })
  .refine(
    (b) => (b.epoch === undefined) === (b.token === undefined),
    'a claim is its epoch and its token: both, or neither',
  )
const NoBody = z.strictObject({})
const AssignBody = z.strictObject({ for: ActorRef.nullable() })
const NeedsBody = z.strictObject({ needs: needsList(Ref) })
const CancelBody = z.strictObject({ reason: Note })

/** A new claim's token: the caller's own, or 32 random bytes; only its hash is kept. */
async function newClaim(lease: number | undefined, token: string | undefined): Promise<NewClaim> {
  const until = Date.now() + leaseMs(lease)
  const t =
    token ??
    btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  return { token: t, tokenHash: await sha256Hex(t), until }
}

async function proofOf(b: { epoch: number; token: string }): Promise<Proof> {
  return { epoch: b.epoch, tokenHash: await sha256Hex(b.token) }
}

function taskId(ctx: Ctx): Seq {
  return messageId(ctx.params.id!)
}

/** Labels from `k=v` and `k=a|b` query values, `k` alone for "has it". */
function taskListQuery(ctx: Ctx) {
  const { board, caller, query: q } = ctx
  onlyKeys(q, ['channel', 'state', 'label', 'by', 'owner', 'for', 'needs', 'after', 'limit', 'latest'])
  const f = parseFilter(new URLSearchParams([...q].filter(([k]) => k === 'channel' || k === 'label')))
  const state = q.get('state') ?? 'open'
  const states = ['open', 'all', 'waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled']
  if (!states.includes(state)) throw invalid(`state: one of ${states.join(', ')}`)
  const latestRaw = q.get('latest')
  if (latestRaw !== null && !['true', 'false', '1', '0'].includes(latestRaw))
    throw invalid('latest: true or false')
  const latest = latestRaw === 'true' || latestRaw === '1'
  const after = q.get('after')
  if (latest && after !== null)
    throw invalid('latest reads every task to find the last active: it takes no after')
  const resolveIds = (value: string | null) =>
    value === null ? undefined : board.identity.resolveHandle(value === 'me' ? caller.actor.id : value)
  const owners = resolveIds(q.get('owner'))
  const needs = q.get('needs')
  let neededId: Seq | undefined
  if (needs !== null) {
    if (needs.length < 1 || needs.length > 128) throw invalid('needs: a task ID')
    neededId = (parseMessageId(needs) ?? -1) as Seq
  }
  return {
    ...(f.channel ? { channel: f.channel } : {}),
    state,
    labels: f.labels,
    ...(q.has('by') ? { by: resolveIds(q.get('by')) } : {}),
    ...(owners ? { owner: [...new Set([q.get('owner')!, ...owners.map((a) => a.split('+')[0]!)])] } : {}),
    ...(q.has('for') ? { for: resolveIds(q.get('for')) } : {}),
    ...(neededId !== undefined ? { needs: neededId } : {}),
    ...(after !== null ? { after: parseCursor(after, board.log.head()) } : {}),
    limit: intParam(q, 'limit', 1, 500) ?? 50,
    latest,
  }
}

const TASK_ROUTES: Route[] = [
  {
    method: 'GET',
    path: '/tasks',
    op: 'tasks',
    run: (ctx) => ctx.board.tasks.list(ctx.caller, taskListQuery(ctx)),
  },
  {
    method: 'POST',
    path: '/tasks',
    op: 'createTask',
    body: CreateTaskBody,
    status: 201,
    run: async ({ board, caller }, b: z.infer<typeof CreateTaskBody>) => {
      const claim = b.claim ? await newClaim(b.lease, b.token) : null
      return board.tasks.create(caller, {
        root:
          b.re !== undefined
            ? { kind: 're', re: messageId(b.re) }
            : {
                kind: 'root',
                channel: b.channel!,
                text: b.text ?? '',
                labels: b.labels ?? {},
                attachments: b.attachments ?? [],
                noSync: b.noSync ?? false,
                ...(b.id !== undefined ? { clientId: b.id } : {}),
              },
        needs: b.needs ?? [],
        for: b.for,
        claim,
        hold: b.hold ? { kind: b.hold.kind ?? null, reason: b.hold.reason } : null,
      })
    },
  },
  {
    method: 'POST',
    path: '/tasks/batch',
    op: 'createTasks',
    body: CreateTasksBody,
    bodyMax: BATCH_BODY_MAX,
    status: 201,
    run: async ({ board, caller }, b: z.infer<typeof CreateTasksBody>) => {
      if (b.tasks.length > 100) {
        throw new HttpError(
          400,
          'batch_too_large',
          `a batch is at most 100 tasks, got ${b.tasks.length}: send it in parts`,
        )
      }
      const tasks: BatchTask[] = b.tasks.map((raw, at) => {
        const parsed = BatchTaskBody.safeParse(raw)
        if (!parsed.success) {
          const issue = parsed.error.issues[0]!
          throw invalid(`tasks.${at}${issue.path.length ? `.${issue.path.join('.')}` : ''}: ${issue.message}`)
        }
        const t = parsed.data
        return {
          ...(t.key !== undefined ? { key: t.key } : {}),
          text: t.text,
          labels: t.labels ?? {},
          noSync: t.noSync ?? false,
          attachments: t.attachments ?? [],
          needs: t.needs ?? [],
          for: t.for ?? null,
          ...(t.hold ? { hold: { kind: t.hold.kind ?? null, reason: t.hold.reason } } : {}),
        }
      })
      const digest = b.request ?? (await sha256Hex(canonical({ channel: b.channel, tasks: b.tasks })))
      return board.tasks.createBatch(caller, b.channel, tasks, b.id, digest)
    },
  },
  {
    method: 'GET',
    path: '/tasks/batch/:id',
    op: 'createdTasks',
    run: ({ board, caller, params, query: q }) => {
      onlyKeys(q, ['request'])
      return board.tasks.batch(caller, params.id!, q.get('request') ?? undefined)
    },
  },
  {
    method: 'POST',
    path: '/tasks/claim',
    op: 'claimReadyTask',
    body: ClaimReadyBody,
    run: async ({ board, caller }, b: z.infer<typeof ClaimReadyBody>) => {
      const { cursor, ...out } = board.tasks.claimNext(caller, {
        channel: b.channel,
        label: b.label ?? {},
        from: b.from ?? [],
        claim: await newClaim(b.lease, b.token),
      })
      // The Worker holds a claim's `wait`: it parks on the feed after this cursor and asks again.
      return new Response(JSON.stringify(out), {
        headers: { ...JSON_HEADERS, ...(out.task === null ? { 'x-ob-cursor': cursor } : {}) },
      })
    },
  },
  {
    method: 'POST',
    path: '/tasks/:id/claim',
    op: 'claimTask',
    body: ClaimTaskBody,
    run: async (ctx, b: z.infer<typeof ClaimTaskBody>) =>
      ctx.board.tasks.claim(ctx.caller, taskId(ctx), await newClaim(b.lease, b.token)),
  },
  {
    method: 'POST',
    path: '/tasks/:id/renew',
    op: 'renewTask',
    body: RenewBody,
    run: async (ctx, b: z.infer<typeof RenewBody>) =>
      ctx.board.tasks.renew(ctx.caller, taskId(ctx), await proofOf(b), Date.now() + leaseMs(b.lease)),
  },
  {
    method: 'POST',
    path: '/tasks/:id/release',
    op: 'releaseTask',
    body: ReleaseBody,
    run: async (ctx, b: z.infer<typeof ReleaseBody>) =>
      ctx.board.tasks.release(ctx.caller, taskId(ctx), await proofOf(b)),
  },
  {
    method: 'POST',
    path: '/tasks/:id/complete',
    op: 'completeTask',
    body: CompleteBody,
    run: async (ctx, b: z.infer<typeof CompleteBody>) =>
      ctx.board.tasks.complete(ctx.caller, taskId(ctx), await proofOf(b), b.result ?? null),
  },
  {
    method: 'POST',
    path: '/tasks/:id/fail',
    op: 'failTask',
    body: FailBody,
    run: async (ctx, b: z.infer<typeof FailBody>) =>
      ctx.board.tasks.fail(ctx.caller, taskId(ctx), await proofOf(b), b.reason),
  },
  {
    method: 'POST',
    path: '/tasks/:id/block',
    op: 'blockTask',
    body: BlockBody,
    run: async (ctx, b: z.infer<typeof BlockBody>) =>
      ctx.board.tasks.block(
        ctx.caller,
        taskId(ctx),
        b.reason,
        b.kind ?? null,
        b.epoch !== undefined ? await proofOf({ epoch: b.epoch, token: b.token! }) : undefined,
      ),
  },
  {
    method: 'POST',
    path: '/tasks/:id/unblock',
    op: 'unblockTask',
    body: NoBody,
    run: (ctx) => ctx.board.tasks.unblock(ctx.caller, taskId(ctx)),
  },
  {
    method: 'POST',
    path: '/tasks/:id/reopen',
    op: 'reopenTask',
    body: NoBody,
    run: (ctx) => ctx.board.tasks.reopen(ctx.caller, taskId(ctx)),
  },
  {
    method: 'POST',
    path: '/tasks/:id/assign',
    op: 'assignTask',
    body: AssignBody,
    run: (ctx, b: z.infer<typeof AssignBody>) => ctx.board.tasks.assign(ctx.caller, taskId(ctx), b.for),
  },
  {
    method: 'POST',
    path: '/tasks/:id/needs',
    op: 'setTaskNeeds',
    body: NeedsBody,
    run: (ctx, b: z.infer<typeof NeedsBody>) => ctx.board.tasks.setNeeds(ctx.caller, taskId(ctx), b.needs),
  },
  {
    method: 'POST',
    path: '/tasks/:id/cancel',
    op: 'cancelTask',
    body: CancelBody,
    run: (ctx, b: z.infer<typeof CancelBody>) => ctx.board.tasks.cancel(ctx.caller, taskId(ctx), b.reason),
  },
]

// ---------------------------------------------------------------- schedules

const Duration = z.string().regex(/^\d+(\.\d+)?(s|m|h|d)$/, 'durations look like 30s, 30m, 12h, or 1d')
const ScheduleBody = z
  .strictObject({
    channel: channelPath.optional(),
    re: Ref.optional(),
    text: z.string().default(''),
    labels: labels.optional(),
    noSync: z.boolean().optional(),
    attachments: AttachmentIds.optional(),
    in: Duration.optional(),
    at: z.string().max(64).optional(),
    every: Duration.optional(),
    until: z.string().max(64).optional(),
    for: Duration.optional(),
    times: z.number().int().positive().optional(),
  })
  .refine(
    (b) => (b.channel === undefined) !== (b.re === undefined),
    'a schedule needs channel for a new thread, or re for a reply',
  )

const SCHEDULE_ROUTES: Route[] = [
  {
    method: 'POST',
    path: '/schedules',
    op: 'schedule',
    body: ScheduleBody,
    status: 201,
    run: ({ board, caller }, b: z.infer<typeof ScheduleBody>) => {
      const timing = parseTiming(b, Date.now())
      return board.schedules.create(caller, {
        ...(b.channel !== undefined ? { channel: b.channel } : {}),
        ...(b.re !== undefined ? { re: messageId(b.re) } : {}),
        text: b.text,
        labels: b.labels ?? {},
        noSync: b.noSync ?? false,
        attachments: b.attachments ?? [],
        timing,
      })
    },
  },
  {
    method: 'GET',
    path: '/schedules',
    op: 'schedules',
    run: ({ board, caller, query: q }) => {
      onlyKeys(q, ['re', 'channel', 'by', 'all'])
      const all = q.get('all')
      if (all !== null && !['true', 'false', '1', '0'].includes(all)) throw invalid('all: true or false')
      const re = q.get('re')
      const by = q.get('by')
      return board.schedules.list(caller, {
        ...(re !== null ? { re: messageId(re) } : {}),
        ...(q.get('channel') !== null ? { channel: q.get('channel')! } : {}),
        ...(by !== null ? { by: board.identity.resolveHandle(by === 'me' ? caller.actor.id : by) } : {}),
        all: all === 'true' || all === '1',
      })
    },
  },
  {
    method: 'POST',
    path: '/schedules/:id/cancel',
    op: 'cancelSchedule',
    body: NoBody,
    run: ({ board, caller, params }) => board.schedules.cancel(caller, params.id!),
  },
]

// ---------------------------------------------------------------- schemas and files

const SchemaBody = z.strictObject({
  name: z.string().min(1).max(200),
  version: z.number().int().min(1),
  description: z.string().min(1).optional(),
  schema: z.record(z.string(), z.unknown()),
})

const SCHEMA_ROUTES: Route[] = [
  { method: 'GET', path: '/schemas', op: 'schemas', run: ({ board }) => board.schemas.list() },
  {
    method: 'GET',
    path: '/schemas/:id',
    op: 'schema',
    run: ({ board, params }) => board.schemas.get(params.id!),
  },
  {
    method: 'POST',
    path: '/schemas',
    op: 'createSchema',
    body: SchemaBody,
    run: ({ board, caller }, b: z.infer<typeof SchemaBody>) => {
      const out = board.schemas.register(caller, b)
      return out.created ? new Response(JSON.stringify(out), { status: 201, headers: JSON_HEADERS }) : out
    },
  },
  {
    // open-board's own: POST /schemas that also takes `pattern`. POST /schemas keeps refusing it.
    method: 'POST',
    path: '/_ob/schemas',
    op: 'obCreateSchema',
    body: SchemaBody,
    run: ({ board, caller }, b: z.infer<typeof SchemaBody>) => {
      const out = board.schemas.register(caller, b, true)
      return out.created ? new Response(JSON.stringify(out), { status: 201, headers: JSON_HEADERS }) : out
    },
  },
]

// ---------------------------------------------------------------- rules (open-board's own)

const RuleBody = z.strictObject({
  channel: z.string().min(1).max(2049),
  root: z.strictObject({
    task: z.enum(['any', 'task', 'held']).optional(),
    blocks: z.array(z.string().min(1).max(86)).max(16).optional(),
    number: z.boolean().optional(),
  }),
})
const RuleDeleteBody = z.strictObject({ channel: z.string().min(1).max(2049) })

const RULE_ROUTES: Route[] = [
  { method: 'GET', path: '/_ob/rules', op: 'obRules', run: ({ board, caller }) => board.rules.list(caller) },
  {
    method: 'POST',
    path: '/_ob/rules',
    op: 'obSetRule',
    body: RuleBody,
    run: ({ board, caller }, b: z.infer<typeof RuleBody>) => board.rules.set(caller, b.channel, b.root),
  },
  {
    method: 'POST',
    path: '/_ob/rules/delete',
    op: 'obDeleteRule',
    body: RuleDeleteBody,
    run: ({ board, caller }, b: z.infer<typeof RuleDeleteBody>) => board.rules.delete(caller, b.channel),
  },
]

const UploadStartBody = z.strictObject({
  name: z.string().max(1024).nullable().optional(),
  type: z.string().max(1024).nullable().optional(),
  size: z.number().int().positive(),
  sha256: z
    .string()
    .regex(/^[A-Za-z0-9+/]{43}=$/, 'sha256 is the SHA-256 in base64')
    .optional(),
})

const FILE_ROUTES: Route[] = [
  {
    method: 'POST',
    path: '/attachments',
    op: 'upload',
    status: 201,
    run: ({ board, caller, request }) => board.files.upload(caller, request),
  },
  {
    method: 'GET',
    path: '/attachments/:id',
    op: 'attachment',
    run: ({ board, caller, params, request }) =>
      board.files.download(caller, params.id!, request.headers.get('range')),
  },
  {
    // The body is checked after the 501, so a board without R2 answers no_direct_uploads to anything.
    method: 'POST',
    path: '/attachments/uploads',
    op: 'uploadStart',
    body: z.unknown(),
    run: ({ board, caller, request }, body) => {
      if (!board.files.directUploads) throw noDirectUploads()
      return board.files.startUpload(
        caller,
        parsed(UploadStartBody, body),
        request.headers.get('x-ob-mount') ?? 'https://board',
      )
    },
  },
  {
    method: 'POST',
    path: '/attachments/uploads/:id',
    op: 'uploadFinish',
    status: 201,
    body: z.unknown(),
    run: ({ board, caller, params }) => board.files.finishUpload(caller, params.id!),
  },
]

// ---- watchers: callers pull; this board wakes no URL and no path

const RegisterBody = z.strictObject({
  // The registration's own cap (too_many_watchers) is far lower; this only stops zod walking a huge record.
  watch: fewKeys(
    z.record(
      z.string().max(64),
      z.strictObject({ tail: z.string().max(2000), when: z.unknown().optional() }),
    ),
    1024,
    'watchers',
  ),
  sync: z.array(z.strictObject({ key: z.string().max(64), platform: z.string().max(64) })).optional(),
  url: z.string().max(2048).nullable().optional(),
  path: z.string().max(2048).nullable().optional(),
  branch: z.string().max(256).nullable().optional(),
})
const AckBody = z.strictObject({
  lease: z.string().min(1).max(128),
  error: z.string().max(10_000).optional(),
  skip: z.boolean().optional(),
})

/**
 * GET /watchers/matches without its wait, which the Worker holds (relay.ts). With nothing to
 * pull, `x-ob-next` says when a held or waiting match frees up.
 */
function matches(ctx: Ctx): Response {
  onlyKeys(ctx.query, ['limit', 'wait'])
  const limit = intParam(ctx.query, 'limit', 1, PULL_LIMIT_MAX) ?? PULL_LIMIT_DEFAULT
  const wait = ctx.query.get('wait')
  if (wait !== null && !(wait !== '' && Number(wait) >= 0 && Number(wait) <= PULL_WAIT_MAX_S)) {
    throw invalid(`wait: seconds, at most ${PULL_WAIT_MAX_S}`)
  }
  const { matches, next } = ctx.board.watchers.pull(ctx.caller, limit, Date.now())
  // A pull that dropped a head (failed, unreadable) moved its queue on: other parked pulls ask again.
  for (const owner of ctx.board.watchers.takeWoken()) ctx.board.feed.nudge(owner)
  const headers: Record<string, string> = { ...JSON_HEADERS, 'x-ob-pulled': String(matches.length) }
  if (next !== null) headers['x-ob-next'] = String(next)
  return new Response(JSON.stringify({ matches }), { headers })
}

const WATCHER_ROUTES: Route[] = [
  {
    method: 'GET',
    path: '/watchers',
    op: 'watchers',
    run: ({ board, caller }) => board.watchers.list(caller),
  },
  {
    method: 'POST',
    path: '/watchers',
    op: 'register',
    body: RegisterBody,
    run: ({ board, caller }, b: z.infer<typeof RegisterBody>) => board.watchers.register(caller, b),
  },
  { method: 'GET', path: '/watchers/matches', op: 'matches', run: matches },
  {
    method: 'POST',
    path: '/watchers/matches/:id/ack',
    op: 'ack',
    body: AckBody,
    run: ({ board, caller, params }, b: z.infer<typeof AckBody>) => {
      board.watchers.ack(caller, params.id!, b, Date.now())
      // An ack can free the next match in its thread: a parked pull asks again.
      for (const owner of board.watchers.takeWoken()) board.feed.nudge(owner)
      return { ok: true }
    },
  },
]

export const ROUTES: Route[] = [
  { method: 'GET', path: '/me', op: 'me', run: (c) => me(c.caller) },
  {
    method: 'GET',
    path: '/channels',
    op: 'channels',
    run: ({ board, caller, query: q }) => {
      onlyKeys(q, ['prefix', 'after', 'limit'])
      const prefix = q.get('prefix')
      if (prefix !== null && (prefix.length < 1 || prefix.length > 501))
        throw invalid('prefix: 1 to 501 characters')
      const after = q.get('after')
      if (after !== null && (after.length < 1 || after.length > 1024)) throw invalid("after: a page's next")
      return board.messages.channels(caller, prefix, intParam(q, 'limit', 1, 500) ?? 100, after)
    },
  },
  {
    method: 'POST',
    path: '/channels',
    op: 'createChannel',
    body: ChannelBody,
    run: ({ board, caller }, body: z.infer<typeof ChannelBody>) => {
      const out = board.messages.createChannel(caller, body.path)
      return out.created ? new Response(JSON.stringify(out), { status: 201, headers: JSON_HEADERS }) : out
    },
  },
  {
    method: 'GET',
    path: '/actors',
    op: 'actors',
    run: ({ board, caller }) => board.identity.list(caller, board.log.head()),
  },
  {
    method: 'GET',
    path: '/messages',
    op: 'channelMessages',
    run: ({ board, caller, query: q }) => {
      onlyKeys(q, ['channel', 'after', 'limit'])
      const channel = q.get('channel')
      if (channel === null) throw invalid('channel: required, one channel by its whole name')
      if (!isChannel(channel)) throw invalid(`channel: ${JSON.stringify(channel)} isn't one channel`)
      const after = q.get('after')
      return board.messages.channelMessages(
        caller,
        channel,
        after === null ? null : parseCursor(after, board.log.head()),
        intParam(q, 'limit', 1, 500) ?? 50,
      )
    },
  },
  {
    method: 'POST',
    path: '/messages',
    op: 'post',
    body: PostBody,
    status: 201,
    run: ({ board, caller }, b: z.infer<typeof PostBody>) => {
      if ((b.channel === undefined) === (b.re === undefined))
        throw invalid('a post needs channel or re, not both')
      if (b.after !== undefined && b.re === undefined) throw invalid('after: only for replies')
      if (b.sync?.length) {
        if (b.noSync) throw invalid('sync contradicts noSync')
        if (b.re !== undefined) throw invalid('sync: only for posts')
        throw new HttpError(403, 'forbidden', 'this board runs no sync: no target can take this thread')
      }
      const common = {
        text: b.text,
        labels: b.labels ?? {},
        attachments: b.attachments ?? [],
        noSync: b.noSync ?? false,
        ...(b.id !== undefined ? { clientId: b.id } : {}),
      }
      if (b.channel !== undefined)
        return board.messages.post(caller, { kind: 'root', channel: b.channel, ...common })
      let after: Seq | undefined
      if (b.after !== undefined) {
        const id = parseMessageId(b.after)
        if (id === null)
          throw new HttpError(400, 'invalid_after', `after: ${JSON.stringify(b.after)} isn't a message`)
        after = id
      }
      return board.messages.post(caller, {
        kind: 'reply',
        re: messageId(b.re!),
        ...(after !== undefined ? { after } : {}),
        ...common,
      })
    },
  },
  {
    method: 'GET',
    path: '/threads',
    op: 'threads',
    run: ({ board, caller, query: q }) => {
      onlyKeys(q, ['channel', 're', 'by', 'mentions', 'label', 'from', 'text', 'after', 'before', 'limit'])
      const f = resolveFilter(board, parseFilter(q), caller.actor.id)
      const after = q.get('after')
      const before = q.get('before')
      if (after !== null && before !== null) throw invalid('before and after: page one way at a time')
      return board.messages.threads(caller, f, {
        ...(after !== null ? { after: parseCursor(after, board.log.head()) } : {}),
        ...(before !== null ? { before: parseOlder(before) } : {}),
        limit: intParam(q, 'limit', 1, 500) ?? 50,
      })
    },
  },
  {
    method: 'GET',
    path: '/messages/:id',
    op: 'message',
    run: ({ board, caller, params, query: q }) => {
      onlyKeys(q, ['after', 'limit'])
      return board.messages.thread(
        caller,
        messageId(params.id!),
        q.get('after'),
        intParam(q, 'limit', 1, 500),
      )
    },
  },
  {
    method: 'GET',
    path: '/posts/:id',
    op: 'posted',
    run: ({ board, caller, params }) => board.messages.byClientId(caller, params.id!),
  },
  {
    method: 'POST',
    path: '/messages/:id/edit',
    op: 'edit',
    body: EditBody,
    run: ({ board, caller, params }, b: z.infer<typeof EditBody>) =>
      board.messages.edit(caller, messageId(params.id!), b.text, b.revision),
  },
  {
    method: 'POST',
    path: '/messages/:id/delete',
    op: 'delete',
    body: DeleteBody,
    run: ({ board, caller, params }, b: z.infer<typeof DeleteBody>) =>
      board.messages.delete(caller, messageId(params.id!), b.revision),
  },
  {
    method: 'POST',
    path: '/messages/:id/reactions',
    op: 'react',
    body: ReactBody,
    run: ({ board, caller, params }, b: z.infer<typeof ReactBody>) =>
      board.messages.react(caller, messageId(params.id!), b.emoji, b.remove ?? false),
  },
  {
    method: 'POST',
    path: '/messages/:id/labels',
    op: 'label',
    body: LabelBody,
    run: ({ board, caller, params }, b: z.infer<typeof LabelBody>) =>
      board.messages.label(caller, messageId(params.id!), b),
  },
  { method: 'GET', path: '/events', op: 'events', run: events },
  { method: 'GET', path: '/_ob/live', op: 'live', run: live },

  // ---- sync: this board runs none (ADR 0005)
  {
    method: 'POST',
    path: '/messages/:id/sync',
    op: 'sync',
    run: (ctx) => {
      readableMessage(ctx)
      throw new HttpError(404, 'not_found', 'this board runs no sync entry to attach a thread to')
    },
  },
  {
    method: 'GET',
    path: '/messages/:id/sync',
    op: 'synced',
    run: (ctx) => {
      readableMessage(ctx)
      return { targets: [] }
    },
  },
  {
    method: 'POST',
    path: '/messages/:id/typing',
    op: 'typing',
    run: (ctx) => {
      readableMessage(ctx)
      return { targets: [] }
    },
  },
  {
    method: 'GET',
    path: '/links',
    op: 'linked',
    run: refuse(404, 'message_not_found', 'this board synced no platform link'),
  },
  { method: 'POST', path: '/sync/imports', op: 'syncImport', run: NO_SYNC },
  { method: 'POST', path: '/sync/receipts', op: 'syncReceipt', run: NO_SYNC },
  { method: 'GET', path: '/sync/threads/:thread', op: 'syncThread', run: NO_SYNC },
  { method: 'GET', path: '/sync/find', op: 'syncFind', run: NO_SYNC },
  { method: 'GET', path: '/sync/copies', op: 'syncCopies', run: NO_SYNC },
  { method: 'GET', path: '/inbox/:key', op: 'inbox', run: NO_SYNC },
  { method: 'POST', path: '/inbox/:key', op: 'inboxPush', run: NO_SYNC },
  { method: 'GET', path: '/inbox/:key/next', op: 'inboxNext', run: NO_SYNC },
  { method: 'POST', path: '/inbox/:key/:id/ack', op: 'inboxAck', run: NO_SYNC },
  { method: 'GET', path: '/sources/:key/read', op: 'readSource', run: NOT_SYNCED },
  { method: 'POST', path: '/sources/:key/join', op: 'joinSource', run: NOT_SYNCED },
  {
    method: 'POST',
    path: '/webhooks/:key',
    op: 'webhook',
    open: true,
    run: refuse(404, 'not_found', 'this board runs no sync entry for that webhook'),
  },

  ...WATCHER_ROUTES,
  {
    method: 'POST',
    path: '/wake',
    op: 'wake',
    open: true,
    run: refuse(404, 'not_found', 'this board wakes no deployment'),
  },

  // ---- grants: none (ADR 0004)
  { method: 'GET', path: '/grants', op: 'grants', run: NO_GRANTS },
  { method: 'POST', path: '/grants', op: 'createGrant', body: z.unknown(), run: grantWrite },
  { method: 'POST', path: '/grants/batch', op: 'createGrants', body: z.unknown(), run: grantWrite },
  { method: 'PATCH', path: '/grants/:id', op: 'updateGrant', run: NO_GRANTS },
  { method: 'GET', path: '/grants/explain', op: 'explain', run: NO_GRANTS },
  { method: 'POST', path: '/grants/:id/revoke', op: 'revokeGrant', run: NO_GRANTS },

  ...TASK_ROUTES,
  ...SCHEDULE_ROUTES,
  ...SCHEMA_ROUTES,
  ...RULE_ROUTES,
  ...FILE_ROUTES,
]

const JSON_HEADERS = { 'content-type': 'application/json' }

/** The route for a method and path, and its decoded params. */
export function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  const parts = path.split('/').filter(Boolean)
  for (const route of ROUTES) {
    const want = route.path.split('/').filter(Boolean)
    if (want.length !== parts.length) continue
    const params: Record<string, string> = {}
    let ok = true
    for (let i = 0; i < want.length; i++) {
      const w = want[i]!
      if (w.startsWith(':')) {
        try {
          params[w.slice(1)] = decodeURIComponent(parts[i]!)
        } catch {
          ok = false
        }
      } else if (w !== parts[i]) ok = false
      if (!ok) break
    }
    if (!ok) continue
    if (route.method === method) return { route, params }
  }
  return null
}

async function readBody(request: Request, schema: z.ZodType, max: number): Promise<unknown> {
  const text = await readTextCapped(request, max)
  let json: unknown
  try {
    json = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    throw invalid('the body is not JSON')
  }
  return parsed(schema, json)
}

/** `json` as `schema` reads it, else 400 invalid_request naming the first issue. */
function parsed<T extends z.ZodType>(schema: T, json: unknown): z.infer<T> {
  const out = schema.safeParse(json)
  if (!out.success) {
    const issue = out.error.issues[0]!
    const where = issue.path.length ? `${issue.path.join('.')}: ` : ''
    throw invalid(`${where}${issue.message}`)
  }
  return out.data
}

/** Entry point for every request the DO gets from the Worker. */
export async function handle(board: Board, auth: Authenticator, request: Request): Promise<Response> {
  try {
    const url = new URL(request.url)
    if (!board.exists()) throw new HttpError(404, 'board_not_found', `no board named ${board.name}`)
    const found = match(request.method, url.pathname)
    if (!found) throw new HttpError(404, 'not_found', `no route ${request.method} ${url.pathname}`)
    const { route, params } = found
    const mount = request.headers.get('x-ob-mount') ?? 'https://board'
    let caller: Caller
    if (route.open) {
      caller = null as unknown as Caller
    } else {
      caller = await auth.authenticate(request, mount)
    }
    const body = route.body ? await readBody(request, route.body, route.bodyMax ?? JSON_BODY_MAX) : undefined
    const out = await route.run({ board, caller, params, query: url.searchParams, request }, body)
    if (out instanceof Response) return out
    return new Response(JSON.stringify(out), { status: route.status ?? 200, headers: JSON_HEADERS })
  } catch (error) {
    if (error instanceof HttpError) return errorResponse(error)
    console.error('board request failed', error)
    return errorResponse(new HttpError(500, 'internal', 'the board failed to answer: it logged why'))
  }
}
