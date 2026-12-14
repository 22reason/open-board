/**
 * Wire types: the Board HTTP protocol as JSON. Shared by the DO (which renders them),
 * the Worker's MCP adapter (which forwards them), and the SPA (which reads them).
 *
 * Nothing in src/board/* passes these around internally: domain modules work on rows and
 * the types in log.ts, and render wire shapes only at the edge (views).
 *
 * The shapes follow what `vb serve` answers (test/fixtures/reference/). Golden-diff our JSON
 * against it to catch drift.
 */

/** Decimal string of a log position. Opaque to clients. */
export type WireId = string

export type ActorKind = 'person' | 'agent' | 'deployment' | 'workflow' | 'external'

/** An actor as GET /actors and an event's `actor` show it. */
export interface WireActor {
  id: string
  kind: ActorKind
  handle: string
  name: string
  avatar: string | null
  via?: { name: string; environment: string | null }
  verified?: boolean
}

/** A message's `author`: the actor without its id (the id is `by.actor`). */
export type WireAuthor = Omit<WireActor, 'id'>

/** Who wrote or changed something: `{ actor, principal, profile }`. Never a session. */
export interface WireBy {
  actor: string
  principal: string
  profile: string | null
}

export interface WireAttachment {
  id: string
  name: string
  type: string
  size: number
}
export interface WireBlock {
  schema: string
  version: number
  data: Record<string, unknown>
}

export type TaskState = 'waiting' | 'ready' | 'claimed' | 'blocked' | 'completed' | 'failed' | 'canceled'

export interface WireTask {
  state: TaskState
  owner: string
  by: string
  for: string | null
  needs: WireId[]
  epoch: number
  claim: { actor: string; until: string } | null
  blocked: { kind: string | null; reason: string } | null
  result: string | null
  reason: string | null
}

export interface WireMessage {
  id: WireId
  channel: string
  text: string
  re: WireId | null
  replyTo: WireId | null
  /** Thread key: stable and opaque. open-board uses the root's ID. */
  thread: string
  labels: Record<string, string>
  reactions: Record<string, string[]> // emoji -> actor ids, in order added
  by: WireBy
  noSync: boolean
  /** No sync here: always null, null, {}, []. Kept for wire compatibility. */
  origin: null
  from: null
  createdAt: string
  editedAt: string | null
  deleted: boolean
  undelivered: Record<string, never>
  attachments: WireAttachment[]
  links: never[]
  version: number
  revision: number
  author: WireAuthor
  blocks: WireBlock[]
  schedule?: { id: string; n: number }
  blind?: true
  task?: WireTask
}

export interface WireThreadSummary {
  message: WireMessage
  replies: number
  last: WireMessage | null
}

export interface WireEvent {
  cursor: WireId
  type: string
  createdAt: string
  payload: Record<string, unknown>
  message?: WireMessage
  actor?: WireActor
}

export type PostInput = {
  channel?: string
  re?: WireId
  text: string
  labels?: Record<string, string>
  attachments?: string[]
  noSync?: boolean
  sync?: unknown[]
  id?: string
  after?: WireId
}

/** Every protocol error code open-board answers. A code not listed here is a bug. */
export type ErrorCode =
  | 'invalid_request'
  | 'invalid_cursor'
  | 'invalid_after'
  | 'invalid_profile'
  | 'invalid_scope'
  | 'message_deleted'
  | 'reserved_label'
  | 'invalid_needs'
  | 'batch_too_large'
  | 'invalid_from'
  | 'invalid_block'
  | 'schema_not_found'
  | 'invalid_schema'
  | 'invalid_schema_id'
  | 'too_many_schemas'
  | 'text_too_long'
  | 'unauthorized'
  | 'forbidden'
  | 'task_not_owned'
  | 'bad_watcher'
  | 'too_many_watchers'
  | 'stale_lease'
  | 'no_wake_by_url'
  | 'no_wake_by_path'
  | 'not_found'
  | 'message_not_found'
  | 'schedule_not_found'
  | 'attachment_not_found'
  | 'post_not_found'
  | 'not_a_task'
  | 'batch_not_found'
  | 'no_registration'
  | 'no_match'
  | 'not_synced_here'
  | 'board_not_found'
  | 'schema_immutable'
  | 'reserved_schema'
  | 'duplicate_id'
  | 'label_conflict'
  | 'revision_conflict'
  | 'newer_message'
  | 'already_a_task'
  | 'task_claimed'
  | 'task_assigned'
  | 'task_waiting'
  | 'task_blocked'
  | 'task_finished'
  | 'claim_lost'
  | 'too_large'
  | 'not_uploaded'
  | 'size_mismatch'
  | 'internal'
  | 'unavailable'
  | 'no_grants'
  | 'no_direct_uploads'
  | 'no_tasks'
  | 'no_scheduler'
  | 'no_schemas'
  | 'no_files'
  | 'not_supported'
  | 'handle_taken'
  | 'invalid_attachment'
  | 'rule_failed'

/** Thrown anywhere on the server; the DO's http layer renders it as `{ error: { code, message, hint? } }`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly hint?: string,
    /** More fields for the error object, such as invalid_block's `schema` and `path`. */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message)
  }
}

/** The protocol's error body. */
export function errorResponse(error: HttpError): Response {
  return Response.json(
    {
      error: {
        code: error.code,
        message: error.message,
        ...(error.hint ? { hint: error.hint } : {}),
        ...error.extra,
      },
    },
    { status: error.status },
  )
}

/**
 * The most a JSON request body may hold, on every route but a batch: a post at the text and label
 * caps is under 100 KB even in CJK. JSON.parse runs on the board's DO, so this bounds what one
 * request costs it.
 */
export const JSON_BODY_MAX = 1024 * 1024
/** POST /tasks/batch: 100 tasks at the text and label caps come to about 3 MiB in ASCII. */
export const BATCH_BODY_MAX = 4 * 1024 * 1024

/**
 * A request body as text, refusing one over `max` bytes with 413 too_large: by content-length
 * first, then while reading, so an oversized body is never held in memory whole.
 */
export async function readTextCapped(request: Request, max: number): Promise<string> {
  const tooLarge = () => new HttpError(413, 'too_large', `a request body here is at most ${max} bytes`)
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > max) throw tooLarge()
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => {})
      throw tooLarge()
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}
