/**
 * Directory DO: who exists, which tokens name them, which boards exist. One instance.
 * Hit on token cache misses (RPC from board DOs), on admin routes, and on SPA login.
 *
 * Admin HTTP (the Worker forwards /api/admin/* and /api/auth/* here):
 *
 *   POST /api/admin/people     { handle, name?, kind?, email?, can?, admin? }  -> 201 { principal, token }
 *                          kind 'person' (default) | 'deployment' | 'workflow'. People default to can: null (everything);
 *                          others to { '*': ['read','post','react','label'] }.
 *   POST /api/admin/people/:handle  { name?, email?, can?, admin?, disabled? }  -> { principal }, then forget its tokens
 *   POST /api/admin/tokens     { principal, label?, expiresIn? }        -> 201 { id, token, principal, expiresAt } (shown once)
 *   POST /api/admin/tokens/:id/revoke                                    -> { revoked }, then forget(hash) on every board
 *   GET  /api/admin/people, GET /api/admin/tokens (no secrets), GET /api/admin/boards
 *   POST /api/admin/boards     { name }                                  -> 201 { board, url }, then BoardDO.init(name)
 *   DELETE /api/admin/boards/:name?confirm=:name                         -> { board, deleted, files }, after BoardDO.destroy()
 *                          Everything on the board goes: messages, tasks, watchers, its R2 files. `general` and `bb` can't be deleted.
 *
 *   Auth: `authorization: Bearer $ADMIN_SECRET` (bootstrap, constant-time compare), or a token whose
 *   principal has admin = 1.
 *
 *   POST /api/auth/session  { token }  -> Set-Cookie: ob_session=<token>; HttpOnly; Secure; SameSite=Strict; Path=/
 *   POST /api/auth/logout              -> clears it
 */

import { DurableObject } from 'cloudflare:workers'
import { z } from 'zod'
import { type Can, compileCan } from '../board/access'
import {
  type Principal,
  type PrincipalId,
  type PrincipalKind,
  SESSION_COOKIE,
  sha256Hex,
} from '../board/auth'
import { errorResponse, HttpError, readTextCapped } from '../protocol/wire'
import type { Env } from '../worker/index'
import schema from './schema.sql'

interface PrincipalRow {
  id: string
  kind: string
  handle: string
  name: string
  email: string | null
  can: string | null
  admin: number
  created_at: number
  disabled_at: number | null
  [key: string]: SqlStorageValue
}

interface TokenRow {
  hash: string
  id: string
  principal: string
  label: string | null
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  [key: string]: SqlStorageValue
}

const HANDLE = /^[a-z0-9](?:[a-z0-9._-]{0,38}[a-z0-9])?$/
const BOARD = /^[a-z0-9][a-z0-9_-]{0,63}$/
/** Never deleted over the API: `general` is the default board, `bb` holds bb Tasks (bb-tasks repo, ADR 0001). */
const UNDELETABLE = new Set(['general', 'bb'])
const BOT_CAN: Can = { '*': ['read', 'post', 'react', 'label'] }

const CanSchema = z.union([
  z.literal('all'),
  z.array(z.string()),
  z.record(z.string(), z.union([z.literal('all'), z.array(z.string())])),
])

const PersonBody = z.strictObject({
  handle: z.string().regex(HANDLE, 'a handle is lowercase letters, digits, ., _ and -, up to 40'),
  name: z.string().min(1).max(100).optional(),
  kind: z.enum(['person', 'deployment', 'workflow']).optional(),
  email: z.email().optional(),
  can: CanSchema.nullable().optional(),
  admin: z.boolean().optional(),
  label: z.string().max(100).optional(),
})
const PersonPatch = z.strictObject({
  name: z.string().min(1).max(100).optional(),
  email: z.email().nullable().optional(),
  can: CanSchema.nullable().optional(),
  admin: z.boolean().optional(),
  disabled: z.boolean().optional(),
})
const TokenBody = z.strictObject({
  principal: z.string().min(1),
  label: z.string().max(100).optional(),
  expiresIn: z
    .number()
    .int()
    .min(60)
    .max(10 * 365 * 86400)
    .optional(),
})
const BoardBody = z.strictObject({
  name: z.string().regex(BOARD, 'a board name is [a-z0-9][a-z0-9_-]*, up to 64'),
})
const SessionBody = z.strictObject({ token: z.string().min(1).max(200) })

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** `prefix` + n random base62 characters, without modulo bias. */
export function randomId(prefix: string, n: number): string {
  let out = prefix
  while (out.length < prefix.length + n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < 248 && out.length < prefix.length + n) out += BASE62[b % 62]
    }
  }
  return out
}

function timingSafeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

const invalid = (message: string) => new HttpError(400, 'invalid_request', message)

/** Admin and session bodies are small; /api/auth/session takes one before any token is checked. */
const DIRECTORY_BODY_MAX = 64 * 1024

async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const text = await readTextCapped(request, DIRECTORY_BODY_MAX)
  let json: unknown
  try {
    json = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    throw invalid('the body is not JSON')
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    throw invalid(`${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}`)
  }
  return parsed.data
}

function view(row: PrincipalRow) {
  return {
    id: row.id,
    kind: row.kind,
    handle: row.handle,
    name: row.name,
    email: row.email,
    can: row.can === null ? null : JSON.parse(row.can),
    admin: row.admin === 1,
    disabled: row.disabled_at !== null,
    createdAt: new Date(row.created_at).toISOString(),
  }
}

function tokenView(row: TokenRow) {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
  return {
    id: row.id,
    principal: row.principal,
    label: row.label,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at),
  }
}

export class Directory extends DurableObject<Env> {
  private sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(schema)
    this.sql.exec("INSERT OR IGNORE INTO boards (name, created_at) VALUES ('general', ?)", Date.now())
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request)
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error)
      console.error('directory request failed', error)
      return errorResponse(new HttpError(500, 'internal', 'the directory failed to answer: it logged why'))
    }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname.replace(/\/+$/, '')
    const m = request.method
    const origin = (this.env.PUBLIC_URL || url.origin).replace(/\/+$/, '')

    if (path === '/api/auth/session' && m === 'POST') return this.session(request, origin)
    if (path === '/api/auth/logout' && m === 'POST') return this.logout(request, origin)

    if (!path.startsWith('/api/admin/')) throw new HttpError(404, 'not_found', 'no such route')
    await this.admin(request)

    if (path === '/api/admin/people' && m === 'GET') {
      return Response.json({
        people: this.sql.exec<PrincipalRow>('SELECT * FROM principals ORDER BY handle').toArray().map(view),
      })
    }
    if (path === '/api/admin/people' && m === 'POST') return this.addPerson(await body(request, PersonBody))
    const person = /^\/api\/admin\/people\/([^/]+)$/.exec(path)
    if (person && m === 'POST')
      return this.changePerson(decodeURIComponent(person[1]!), await body(request, PersonPatch))
    if (path === '/api/admin/tokens' && m === 'GET') {
      return Response.json({
        tokens: this.sql.exec<TokenRow>('SELECT * FROM tokens ORDER BY created_at').toArray().map(tokenView),
      })
    }
    if (path === '/api/admin/tokens' && m === 'POST') return this.mint(await body(request, TokenBody))
    const revoke = /^\/api\/admin\/tokens\/([^/]+)\/revoke$/.exec(path)
    if (revoke && m === 'POST') return this.revoke(decodeURIComponent(revoke[1]!))
    if (path === '/api/admin/boards' && m === 'GET') {
      return Response.json({
        boards: this.sql
          .exec<{ name: string; created_at: number }>('SELECT name, created_at FROM boards ORDER BY name')
          .toArray()
          .map((b) => ({
            name: b.name,
            createdAt: new Date(b.created_at).toISOString(),
            url: boardUrl(origin, b.name),
          })),
      })
    }
    if (path === '/api/admin/boards' && m === 'POST') {
      const { name } = await body(request, BoardBody)
      const existing = this.sql.exec('SELECT 1 FROM boards WHERE name = ?', name).toArray().length > 0
      if (!existing) this.sql.exec('INSERT INTO boards (name, created_at) VALUES (?, ?)', name, Date.now())
      if (name !== 'general') await this.boardStub(name).init(name)
      return Response.json(
        { board: name, url: boardUrl(origin, name), created: !existing },
        { status: existing ? 200 : 201 },
      )
    }
    const board = /^\/api\/admin\/boards\/([^/]+)$/.exec(path)
    if (board && m === 'DELETE')
      return this.deleteBoard(decodeURIComponent(board[1]!), url.searchParams.get('confirm'))
    throw new HttpError(404, 'not_found', 'no such route')
  }

  /**
   * Deletes a board and everything on it. `confirm` repeats the name, so a wrong path can't delete
   * another board. The board is wiped first and leaves the list last, so a failed wipe can be retried.
   */
  private async deleteBoard(name: string, confirm: string | null): Promise<Response> {
    if (!BOARD.test(name)) throw invalid('a board name is [a-z0-9][a-z0-9_-]*, up to 64')
    if (UNDELETABLE.has(name)) throw invalid(`the ${name} board cannot be deleted`)
    if (confirm !== name) throw invalid(`to delete this board, repeat its name: ?confirm=${name}`)
    const known = this.sql.exec('SELECT 1 FROM boards WHERE name = ?', name).toArray().length > 0
    if (!known) throw new HttpError(404, 'board_not_found', `no board named ${name}`)
    const files = await this.boardStub(name).destroy()
    this.sql.exec('DELETE FROM boards WHERE name = ?', name)
    return Response.json({ board: name, deleted: true, files })
  }

  /** ADMIN_SECRET, or a token of an admin principal. */
  private async admin(request: Request): Promise<void> {
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]
    if (!bearer)
      throw new HttpError(401, 'unauthorized', 'send authorization: Bearer <ADMIN_SECRET or an admin token>')
    if (this.env.ADMIN_SECRET && timingSafeEqual(bearer, this.env.ADMIN_SECRET)) return
    const principal = await this.resolveToken(await sha256Hex(bearer))
    if (!principal) throw new HttpError(401, 'unauthorized', 'this token is unknown, revoked, or expired')
    const row = this.sql
      .exec<{ admin: number }>('SELECT admin FROM principals WHERE id = ?', principal.id)
      .one()
    if (row.admin !== 1) throw new HttpError(403, 'forbidden', 'admin routes need an admin')
  }

  private addPerson(b: z.infer<typeof PersonBody>): Promise<Response> {
    const kind: PrincipalKind = b.kind ?? 'person'
    const id = `ob:${kind === 'person' ? 'user' : 'bot'}:${b.handle}`
    if (this.sql.exec('SELECT 1 FROM principals WHERE handle = ? OR id = ?', b.handle, id).toArray().length) {
      throw new HttpError(409, 'handle_taken', `${b.handle} is taken`)
    }
    if (b.email && this.sql.exec('SELECT 1 FROM principals WHERE email = ?', b.email).toArray().length) {
      throw new HttpError(409, 'handle_taken', `${b.email} is bound to someone already`)
    }
    const can = b.can === undefined ? (kind === 'person' ? null : BOT_CAN) : b.can
    if (can !== null) compileCan(can as Can)
    this.sql.exec(
      'INSERT INTO principals (id, kind, handle, name, email, can, admin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      kind,
      b.handle,
      b.name ?? b.handle,
      b.email?.toLowerCase() ?? null,
      can === null ? null : JSON.stringify(can),
      b.admin ? 1 : 0,
      Date.now(),
    )
    return this.mintFor(id, b.label ?? 'first', null, true)
  }

  private async changePerson(handle: string, b: z.infer<typeof PersonPatch>): Promise<Response> {
    const row = this.sql.exec<PrincipalRow>('SELECT * FROM principals WHERE handle = ?', handle).toArray()[0]
    if (!row) throw new HttpError(404, 'not_found', `no one has handle ${handle}`)
    if (b.can !== undefined && b.can !== null) compileCan(b.can as Can)
    if (b.name !== undefined) this.sql.exec('UPDATE principals SET name = ? WHERE id = ?', b.name, row.id)
    if (b.email !== undefined) {
      this.sql.exec('UPDATE principals SET email = ? WHERE id = ?', b.email?.toLowerCase() ?? null, row.id)
    }
    if (b.can !== undefined) {
      this.sql.exec(
        'UPDATE principals SET can = ? WHERE id = ?',
        b.can === null ? null : JSON.stringify(b.can),
        row.id,
      )
    }
    if (b.admin !== undefined)
      this.sql.exec('UPDATE principals SET admin = ? WHERE id = ?', b.admin ? 1 : 0, row.id)
    if (b.disabled !== undefined) {
      this.sql.exec(
        'UPDATE principals SET disabled_at = ? WHERE id = ?',
        b.disabled ? Date.now() : null,
        row.id,
      )
    }
    // Boards cache what a credential resolved to, tokens and Access sessions alike: drop it
    // everywhere so the change bites now. Losing access also closes the principal's sockets.
    const close = b.disabled === true || b.can !== undefined || b.email !== undefined
    await this.forgetPrincipalEverywhere(row.id, close)
    const after = this.sql.exec<PrincipalRow>('SELECT * FROM principals WHERE id = ?', row.id).one()
    return Response.json({ principal: view(after) })
  }

  private mint(b: z.infer<typeof TokenBody>): Promise<Response> {
    const row = this.sql
      .exec<{ id: string }>('SELECT id FROM principals WHERE id = ? OR handle = ?', b.principal, b.principal)
      .toArray()[0]
    if (!row) throw new HttpError(404, 'not_found', `no principal ${b.principal}`)
    return this.mintFor(row.id, b.label ?? null, b.expiresIn ? Date.now() + b.expiresIn * 1000 : null, false)
  }

  private async mintFor(
    principal: string,
    label: string | null,
    expiresAt: number | null,
    withPrincipal: boolean,
  ): Promise<Response> {
    const token = randomId('ob_', 32)
    const id = randomId('tok_', 16)
    const hash = await sha256Hex(token)
    this.sql.exec(
      'INSERT INTO tokens (hash, id, principal, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      hash,
      id,
      principal,
      label,
      Date.now(),
      expiresAt,
    )
    const p = this.sql.exec<PrincipalRow>('SELECT * FROM principals WHERE id = ?', principal).one()
    const out = withPrincipal
      ? { principal: view(p), token, tokenId: id }
      : { id, token, principal, expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString() }
    return Response.json(out, { status: 201 })
  }

  private async revoke(id: string): Promise<Response> {
    const row = this.sql.exec<TokenRow>('SELECT * FROM tokens WHERE id = ?', id).toArray()[0]
    if (!row) throw new HttpError(404, 'not_found', `no token ${id}`)
    if (row.revoked_at !== null) return Response.json({ revoked: false })
    this.sql.exec('UPDATE tokens SET revoked_at = ? WHERE id = ?', Date.now(), id)
    await this.forgetEverywhere([row.hash])
    return Response.json({ revoked: true })
  }

  private async forgetEverywhere(hashes: string[]): Promise<void> {
    if (!hashes.length) return
    const boards = this.sql.exec<{ name: string }>('SELECT name FROM boards').toArray()
    const calls = boards.flatMap((b) => hashes.map((h) => this.boardStub(b.name).forget(h)))
    const results = await Promise.allSettled(calls)
    for (const r of results) if (r.status === 'rejected') console.error('forget failed on a board', r.reason)
  }

  private async forgetPrincipalEverywhere(id: string, close: boolean): Promise<void> {
    const boards = this.sql.exec<{ name: string }>('SELECT name FROM boards').toArray()
    const results = await Promise.allSettled(
      boards.map((b) => this.boardStub(b.name).forgetPrincipal(id, close)),
    )
    for (const r of results) if (r.status === 'rejected') console.error('forget failed on a board', r.reason)
  }

  private boardStub(name: string) {
    return this.env.BOARD.get(this.env.BOARD.idFromName(`board:${name}`))
  }

  private async session(request: Request, origin: string): Promise<Response> {
    const from = request.headers.get('origin')
    if (from && from !== new URL(origin).origin)
      throw new HttpError(403, 'forbidden', 'sign in from the board itself')
    const { token } = await body(request, SessionBody)
    const principal = await this.resolveToken(await sha256Hex(token))
    if (!principal) throw new HttpError(401, 'unauthorized', 'this token is unknown, revoked, or expired')
    const secure = origin.startsWith('https://') ? '; Secure' : ''
    const maxAge = principal.expiresAt
      ? Math.max(0, Math.floor((principal.expiresAt - Date.now()) / 1000))
      : 31536000
    return Response.json(
      {
        principal: { id: principal.id, kind: principal.kind, handle: principal.handle, name: principal.name },
      },
      {
        headers: {
          'set-cookie': `${SESSION_COOKIE}=${token}; HttpOnly${secure}; SameSite=Strict; Path=/; Max-Age=${maxAge}`,
        },
      },
    )
  }

  private logout(request: Request, origin: string): Response {
    const from = request.headers.get('origin')
    if (from && from !== new URL(origin).origin)
      throw new HttpError(403, 'forbidden', 'sign out from the board itself')
    const secure = origin.startsWith('https://') ? '; Secure' : ''
    return Response.json(
      { ok: true },
      {
        headers: {
          'set-cookie': `${SESSION_COOKIE}=; HttpOnly${secure}; SameSite=Strict; Path=/; Max-Age=0`,
        },
      },
    )
  }

  // ---- RPC

  /** SHA-256 hex of a bearer token -> its principal, or null (unknown, revoked, expired, disabled). */
  async resolveToken(hash: string): Promise<Principal | null> {
    const row = this.sql
      .exec<PrincipalRow & { expires_at: number | null }>(
        `SELECT p.*, t.expires_at AS expires_at FROM tokens t JOIN principals p ON p.id = t.principal
         WHERE t.hash = ? AND t.revoked_at IS NULL AND p.disabled_at IS NULL`,
        hash,
      )
      .toArray()[0]
    if (!row) return null
    if (row.expires_at !== null && row.expires_at <= Date.now()) return null
    return principalOf(row, row.expires_at)
  }

  /** A Cloudflare Access email -> the person bound to it, or null. */
  async resolveAccessEmail(email: string): Promise<Principal | null> {
    const row = this.sql
      .exec<PrincipalRow>(
        "SELECT * FROM principals WHERE email = ? AND kind = 'person' AND disabled_at IS NULL",
        email.toLowerCase(),
      )
      .toArray()[0]
    return row ? principalOf(row, null) : null
  }

  /** A principal's access now (schedule sends). null once disabled. */
  async principalNow(id: string): Promise<Principal | null> {
    const row = this.sql
      .exec<PrincipalRow>('SELECT * FROM principals WHERE id = ? AND disabled_at IS NULL', id)
      .toArray()[0]
    return row ? principalOf(row, null) : null
  }
}

function principalOf(row: PrincipalRow, expiresAt: number | null): Principal {
  return {
    id: row.id as PrincipalId,
    kind: row.kind as PrincipalKind,
    handle: row.handle,
    name: row.name,
    can: row.can === null ? null : (JSON.parse(row.can) as Can),
    expiresAt,
  }
}

function boardUrl(origin: string, name: string): string {
  return name === 'general' ? `${origin}/api/board` : `${origin}/api/boards/${name}`
}
