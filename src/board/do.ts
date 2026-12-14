/**
 * BoardDO: one per board. Wires the modules together and is the only place that knows the
 * Cloudflare runtime (fetch, alarm, hibernation callbacks, RPC).
 *
 * Construction runs the DDL (idempotent, versioned in meta.schema_version) before anything
 * else touches storage. The SQL API is synchronous, so no request sees a half-migrated database.
 */

import { DurableObject } from 'cloudflare:workers'
import { errorResponse, HttpError, type WireEvent } from '../protocol/wire'
import { R2Store } from '../storage/store'
import { maxUploadBytes, type StorageEnv, uploadSigner } from '../storage/uploads'
import type { Env } from '../worker/index'
import type { Can } from './access'
import { Authenticator, type DirectoryLookup, type Principal, type TokenCache } from './auth'
import { Feed, principalTag } from './feed'
import { Files } from './files'
import { handle, resolveFilter } from './http'
import { Identity } from './identity'
import { type Committed, Log, type Seq } from './log'
import { Messages } from './messages'
import { Rules } from './rules'
import { Schedules } from './schedules'
import schema from './schema.sql'
import { Schemas } from './schemas'
import { Tasks } from './tasks'
import { Watchers } from './watchers'

export const SCHEMA_VERSION = 6

/**
 * Steps for boards made under an older schema.sql, in order: MIGRATIONS[n] takes version n to
 * n + 1. schema.sql always holds the newest tables, so a new board runs none of them.
 */
export const MIGRATIONS: Record<number, string[]> = {
  // v2: schedules keep the actor they send as, the last send, and who ended them. v1 boards
  // never wrote a schedule (they answered 501), so the defaults never describe a real row.
  1: [
    "ALTER TABLE schedules ADD COLUMN creator TEXT NOT NULL DEFAULT '{}'",
    'ALTER TABLE schedules ADD COLUMN last_id INTEGER',
    'ALTER TABLE schedules ADD COLUMN canceled_by TEXT',
  ],
  // v3: attachments may live in R2 (r2_key). schema.sql has made the uploads table by now.
  2: ['ALTER TABLE attachments ADD COLUMN r2_key TEXT'],
  // v4: registered watchers. Its tables (watcher_registrations, watcher_matches,
  // watcher_failures) are new, so schema.sql's CREATE ... IF NOT EXISTS, which runs first, makes
  // them on an older board too. Nothing to alter.
  3: [],
  // v5: channel rules and per-channel numbers (rules, channel_numbers). Both tables are new, and
  // schema.sql makes them first. No board.number label exists before v5 (board.* keys are the
  // board's own), so channel_numbers starts empty and right.
  4: [],
  // v6: a schedule keeps the hash of the token that made it, and ends when that token stops
  // resolving. Schedules from before have none and end only with their principal, as they did.
  5: ['ALTER TABLE schedules ADD COLUMN creator_token TEXT'],
}

/** Everything a route can reach. Built once per DO instance (per wake). */
export interface Board {
  name: string
  log: Log
  feed: Feed
  identity: Identity
  messages: Messages
  tasks: Tasks
  schedules: Schedules
  schemas: Schemas
  rules: Rules
  files: Files
  watchers: Watchers
  /** Point the alarm at the next lease end or schedule send. */
  rearm(): void
  /** 'general' always; a named board once the Directory created it. */
  exists(): boolean
  /** A committed event as the feed shows it. `now`: with its message as it is now (`last`). */
  render(c: Committed, now?: boolean): WireEvent
  /** `last=N`: the newest N matching events the message still carries, oldest first. */
  latest(n: number, match: (c: Committed) => boolean): { events: WireEvent[]; cursor: Seq }
}

/**
 * The protocol's `last` rule: an event comes back with its message as it is now, so it says only
 * what that message still carries. A reaction since removed is left out; a label change keeps
 * only the values the message still has.
 */
export function carried(event: WireEvent): WireEvent | null {
  const message = event.message
  if (!message) return event
  const payload = event.payload as { emoji?: string; by?: { actor?: string }; set?: Record<string, string> }
  switch (event.type) {
    case 'reaction.added':
    case 'reaction.removed': {
      const who = Object.hasOwn(message.reactions, payload.emoji ?? '')
        ? message.reactions[payload.emoji!]
        : undefined
      return who?.includes(payload.by?.actor ?? '') ? event : null
    }
    case 'labels.changed': {
      const set = Object.fromEntries(
        Object.entries(payload.set ?? {}).filter(
          ([k, v]) => Object.hasOwn(message.labels, k) && message.labels[k] === v,
        ),
      )
      return { ...event, payload: { ...event.payload, set } }
    }
    case 'task.failed':
      return message.task?.reason === (event.payload as { reason?: string }).reason ? event : null
    case 'task.blocked':
      return message.task?.blocked?.reason === (event.payload as { reason?: string }).reason ? event : null
    default:
      return event
  }
}

/** Synchronous in the constructor: the steps and the version bump commit together or not at all. */
export function migrate(sql: SqlStorage): void {
  sql.exec(schema)
  const row = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0]
  if (!row) {
    sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', ?)", String(SCHEMA_VERSION))
    return
  }
  for (let v = Number(row.value); v < SCHEMA_VERSION; v++) {
    for (const step of MIGRATIONS[v] ?? []) sql.exec(step)
    sql.exec("UPDATE meta SET value = ? WHERE key = 'schema_version'", String(v + 1))
  }
}

/** The token cache in SQLite, so it outlives hibernation. */
class SqlTokenCache implements TokenCache {
  constructor(private sql: SqlStorage) {}
  get(hash: string, now: number): Principal | null {
    const row = this.sql
      .exec<{ principal: string; until: number }>(
        'SELECT principal, until FROM token_cache WHERE hash = ?',
        hash,
      )
      .toArray()[0]
    if (!row) return null
    if (row.until <= now) {
      this.sql.exec('DELETE FROM token_cache WHERE hash = ?', hash)
      return null
    }
    return JSON.parse(row.principal) as Principal
  }
  set(hash: string, principal: Principal, until: number): void {
    this.sql.exec(
      'INSERT INTO token_cache (hash, principal, until) VALUES (?, ?, ?) ON CONFLICT (hash) DO UPDATE SET principal = excluded.principal, until = excluded.until',
      hash,
      JSON.stringify(principal),
      until,
    )
    // Expired rows go when anything is cached, so the table stays as small as the active tokens.
    this.sql.exec('DELETE FROM token_cache WHERE until <= ?', Date.now())
  }
  delete(hash: string): void {
    this.sql.exec('DELETE FROM token_cache WHERE hash = ?', hash)
  }
  deletePrincipal(id: string): void {
    this.sql.exec("DELETE FROM token_cache WHERE json_extract(principal, '$.id') = ?", id)
  }
}

export function buildBoard(
  ctx: DurableObjectState,
  name: () => string,
  principalNow: (id: string) => Promise<Principal | null> = async () => null,
  storage: StorageEnv = {},
  tokenNow?: (hash: string) => Promise<Principal | null>,
): Board {
  const sql = ctx.storage.sql
  const identity = new Identity(sql)
  const schemas = new Schemas(sql)
  const rules = new Rules(sql, { knows: (entry) => schemas.knows(entry) })
  const files = new Files(sql, {
    r2: storage.FILES ? new R2Store(storage.FILES) : null,
    prefix: `attachments/${ctx.id.toString()}`,
    signer: uploadSigner(storage),
    maxUploadBytes: maxUploadBytes(storage),
    changed: () => rearm(),
  })
  let log!: Log
  let tasks!: Tasks
  let schedules!: Schedules
  const rearm = () => {
    const next = [tasks.nextExpiry(), schedules.nextDue(), files.nextSweep()].filter(
      (t): t is number => t !== null,
    )
    if (next.length) void ctx.storage.setAlarm(Math.min(...next))
    else void ctx.storage.deleteAlarm()
  }
  const messages = new Messages(sql, {
    get log() {
      return log
    },
    identity,
    blocks: (text) => schemas.check(text),
    files: (s, caller, ids, channel) => files.claim(s, caller, ids, channel),
    tasks: {
      view: (s, id) => tasks.view(s, id),
      onRootEdited: (tx, id, editor) => tasks.onRootEdited(tx, id, editor),
      onRootDeleted: (tx, id, deleter) => tasks.onRootDeleted(tx, id, deleter),
    },
    schedulesOf: (caller, root) => schedules.forThread(caller, root),
    rules,
  })
  tasks = new Tasks(sql, {
    get log() {
      return log
    },
    messages,
    identity,
    rules,
    leasesChanged: rearm,
  })
  schedules = new Schedules(sql, {
    get log() {
      return log
    },
    messages,
    identity,
    blocks: (text) => schemas.check(text),
    files: (s, caller, ids, channel) => files.claim(s, caller, ids, channel),
    rules,
    principalNow,
    ...(tokenNow ? { tokenNow } : {}),
    changed: rearm,
  })
  log = new Log(ctx.storage, [identity, messages, tasks], messages)
  const render = (c: Committed, now = false): WireEvent => {
    const view = c.messageId === null ? null : now ? (messages.view(sql, c.messageId) ?? c.view) : c.view
    return {
      cursor: String(c.seq),
      type: c.type,
      createdAt: new Date(c.at).toISOString(),
      payload: c.payload,
      ...(view ? { message: messages.wire(view) } : {}),
      ...(c.actor ? { actor: identity.wire(c.actor) } : {}),
    }
  }
  const latest = (n: number, match: (c: Committed) => boolean) => {
    const kept = new Map<Seq, WireEvent>()
    // Dropped events don't count toward N, so the check runs inside the scan.
    const { events, cursor } = log.latest(n, (c) => {
      if (!match(c)) return false
      const event = carried(render(c, true))
      if (event) kept.set(c.seq, event)
      return event !== null
    })
    return { events: events.map((c) => kept.get(c.seq)!), cursor }
  }
  const board: Board = {
    get name() {
      return name()
    },
    log,
    identity,
    messages,
    tasks,
    schedules,
    schemas,
    rules,
    files,
    watchers: null as unknown as Watchers,
    rearm,
    feed: null as unknown as Feed,
    exists: () =>
      name() === 'general' || sql.exec("SELECT 1 FROM meta WHERE key = 'created_at'").toArray().length > 0,
    render,
    latest,
  }
  board.feed = new Feed(ctx, {
    log,
    render,
    latest,
    resolve: (filter, sub) => resolveFilter(board, filter, sub.actor),
  })
  board.watchers = new Watchers(sql, { log, resolve: (f, me) => resolveFilter(board, f, me), render })
  log.onCommitting((committed) => board.watchers.match(committed))
  log.onCommit((committed) => {
    board.feed.publish(committed)
    for (const owner of board.watchers.takeWoken()) board.feed.nudge(owner)
  })
  return board
}

/**
 * One boot's view of the DO state. After retire(), every SQL statement, storage call and socket
 * accept made through it throws 404 board_not_found. destroy() retires the running boot before it
 * wipes the storage, so a request, upload or alarm still running on the old Board fails instead of
 * writing into the wiped board, or into one created later under the same name.
 */
export function generation(state: DurableObjectState): { ctx: DurableObjectState; retire(): void } {
  let retired = false
  const live = () => {
    if (retired) throw new HttpError(404, 'board_not_found', 'this board was deleted')
  }
  const fence = <T extends object>(target: T, own: (key: PropertyKey) => unknown) =>
    new Proxy(target, {
      get(t, key) {
        const mine = own(key)
        if (mine !== undefined) return mine
        const v = Reflect.get(t, key, t)
        return typeof v === 'function' ? v.bind(t) : v
      },
    })
  // biome-ignore lint/suspicious/noExplicitAny: it wraps storage and socket methods of every shape
  type Method = (...args: any[]) => unknown
  const guarded =
    (fn: Method, self: object) =>
    (...args: unknown[]) => {
      live()
      return fn.apply(self, args)
    }
  const sql = fence(state.storage.sql, (key) =>
    key === 'exec' ? guarded(state.storage.sql.exec, state.storage.sql) : undefined,
  )
  const storage = fence(state.storage, (key) => {
    if (key === 'sql') return sql
    const v = Reflect.get(state.storage, key, state.storage)
    return typeof v === 'function' ? guarded(v, state.storage) : undefined
  })
  const ctx = fence(state, (key) => {
    if (key === 'storage') return storage
    if (key === 'acceptWebSocket') return guarded(state.acceptWebSocket, state)
    return undefined
  })
  return {
    ctx,
    retire: () => {
      retired = true
    },
  }
}

/** A booted board: its modules, its authenticator, and the switch that retires them. */
interface Booted {
  board: Board
  auth: Authenticator
  retire: () => void
}

/**
 * Whether this DO holds a board's schema: its `meta` table, which schema.sql makes first. Not just
 * any table, since the runtime keeps its own (_cf_KV, _cf_METADATA) in the same SQLite. Reading
 * sqlite_master writes nothing.
 */
export function hasTables(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0
}

export class BoardDO extends DurableObject<Env> {
  /**
   * null while this DO holds no board: no board was ever created under its name, or it was
   * deleted. Such a DO writes nothing (no schema, no name) until init() creates the board or a
   * request for `general` arrives, so a request for an unknown name, with or without a token,
   * leaves no storage behind.
   */
  private live: Booted | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    if (hasTables(ctx.storage.sql)) this.live = this.boot()
    // Keepalives from the Worker never wake the DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  /** The running board, booting it (and so writing its schema) first if this DO has none yet. */
  private open(): Booted {
    this.live ??= this.boot()
    return this.live
  }

  /**
   * Schema, board and authenticator over this DO's storage, all through one generation's fenced
   * view of it. destroy() retires that generation and boots a new one.
   */
  private boot(): Booted {
    const { env } = this
    const { ctx, retire } = generation(this.ctx)
    migrate(ctx.storage.sql)
    const sql = ctx.storage.sql
    const board = buildBoard(
      ctx,
      () => {
        const row = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'name'").toArray()[0]
        return row?.value ?? 'general'
      },
      (id) => this.directory().principalNow(id) as Promise<Principal | null>,
      env,
      (hash) => this.directory().resolveToken(hash) as Promise<Principal | null>,
    )
    const directory: DirectoryLookup = {
      resolveToken: (hash) => this.directory().resolveToken(hash) as Promise<Principal | null>,
      resolveAccessEmail: (email) => this.directory().resolveAccessEmail(email) as Promise<Principal | null>,
    }
    return { board, auth: new Authenticator(directory, env, new SqlTokenCache(sql)), retire }
  }

  private directory() {
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName('directory'))
  }

  /** All HTTP, including the `/_ob/live` upgrade. */
  async fetch(request: Request): Promise<Response> {
    const name = request.headers.get('x-ob-board') ?? 'general'
    // A name no board was created under: answered here, before anything touches storage.
    if (!this.live && name !== 'general') {
      return errorResponse(new HttpError(404, 'board_not_found', `no board named ${name}`))
    }
    const { board, auth } = this.open()
    if (name !== 'general') this.remember(name)
    return handle(board, auth, request)
  }

  /** The board's own name, kept the first time the Worker says it. */
  private remember(name: string): void {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('name', ?)", name)
  }

  /** One alarm for everything timed: lease ends (task.expired), schedule sends, unfinished uploads. */
  async alarm(): Promise<void> {
    const board = this.live?.board
    if (!board) return
    const now = Date.now()
    try {
      board.tasks.expire(now)
      try {
        await board.schedules.fire(now)
      } finally {
        await board.files.sweep(now)
      }
    } finally {
      board.rearm()
    }
  }

  /** Hibernation callbacks. Clients send nothing but auto-answered pings; anything else is ignored. */
  async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {}

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.live?.board.feed.closed(ws)
    try {
      ws.close(code, reason)
    } catch {}
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.live?.board.feed.closed(ws)
  }

  // ---- RPC from the Directory

  /** Mark the board created (Directory's POST /api/admin/boards). */
  async init(name: string): Promise<void> {
    this.open()
    const sql = this.ctx.storage.sql
    sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('name', ?)", name)
    sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('created_at', ?)", String(Date.now()))
  }

  /**
   * Wipe the board (Directory's DELETE /api/admin/boards/:name): the running generation is retired
   * first, so nothing still running on the old Board can write again; then live sockets close, its
   * R2 files go, then all storage and the alarm. Returns how many R2 objects were deleted.
   *
   * After a wipe the DO holds no board, as before one was created: each request is a 404 that
   * writes nothing, and a board created later under the same name starts empty. A failed wipe boots
   * a new generation over whatever is left, and the Directory keeps listing the board so the delete
   * can be retried.
   *
   * Known leak: a direct upload through a signed URL handed out before the delete and PUT after the
   * R2 listing leaves an object under the prefix that nothing serves or sweeps. Deleting a board
   * later created under the same name removes it.
   */
  async destroy(): Promise<number> {
    this.live?.retire()
    let wiped = false
    try {
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1001, 'board deleted')
        } catch {}
      }
      let files = 0
      const bucket = this.env.FILES
      if (bucket) {
        const prefix = `attachments/${this.ctx.id.toString()}/`
        let cursor: string | undefined
        do {
          const page = await bucket.list({ prefix, cursor })
          const keys = page.objects.map((o) => o.key)
          if (keys.length) await bucket.delete(keys)
          files += keys.length
          cursor = page.truncated ? page.cursor : undefined
        } while (cursor)
      }
      await this.ctx.storage.deleteAlarm()
      await this.ctx.storage.deleteAll()
      wiped = true
      return files
    } finally {
      this.live = !wiped && hasTables(this.ctx.storage.sql) ? this.boot() : null
    }
  }

  /** A token was revoked or its principal disabled. */
  async forget(credentialHash: string): Promise<void> {
    if (!this.live) return
    this.live.auth.forget(credentialHash)
    this.live.board.feed.closeFor(credentialHash)
    // The schedules it made end now, not only at their next send.
    this.live.board.schedules.endForToken(credentialHash)
  }

  /**
   * A principal changed. Drops every cached credential that resolved to it, Access sessions
   * included (they're keyed by the JWT, which the Directory never sees). `close`: it was disabled
   * or its access changed, so its live sockets close too.
   */
  async forgetPrincipal(id: string, close: boolean): Promise<void> {
    if (!this.live) return
    const { auth, board } = this.live
    auth.forgetPrincipal(id)
    if (close) board.feed.closeFor(principalTag(id))
    // Its watchers match with what it may read now: nothing, once it's disabled.
    if (close && board.watchers.hasRegistration(id)) {
      const now = await this.directory().principalNow(id)
      board.watchers.setAccess(id, [now ? (now.can ?? 'all') : []] as Can[])
    }
  }
}
