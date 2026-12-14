/**
 * The Worker: a router that never touches board state. Its whole job:
 *
 *   1. Static SPA            served by Workers Static Assets before the Worker runs (no CPU).
 *   2. Token-free routes     GET <mount>/ (discovery), /openapi.json, /avatars/:name, answered here
 *                            so `vb`'s discovery reads never cost a DO request.
 *   3. Holding requests      GET /events as SSE or with wait, POST /tasks/claim and
 *                            GET /watchers/matches with wait: relay.ts holds them on a
 *                            hibernatable live socket into the DO.
 *   4. MCP                   /mcp, /mcp/:board: mcp.ts, a protocol client of (5).
 *   5. File bytes in R2      PUT /attachments/uploads/:id/data (a signed upload) and the body of
 *                            GET /attachments/:id once the DO said yes: files.ts.
 *   6. Everything else       forwarded byte-for-byte to the board's DO.
 *   7. Admin + login         /api/admin/*, /api/auth/* to the Directory DO.
 *
 * It does no auth (an upload URL carries its own signature), no validation, no SQL. Budget: well
 * under 1 ms CPU per request, so the free plan's 10 ms cap is never close. Streaming file bytes
 * costs wall time, not CPU. Protocol knowledge here: `holds()` and the two file routes.
 */

import { BoardDO } from '../board/do'
import { PULL_WAIT_MAX_S } from '../board/watchers'
import { Directory } from '../directory/directory'
import { POLL_MAX_S } from '../protocol/live'
import openapi from '../protocol/openapi.json'
import { avatarResponse } from './avatars'
import { receiveUpload, serveStored, uploadDataPath } from './files'
import { handleMcp, protocolRequest } from './mcp'
import { claimWait, longPoll, matchesWait, sse } from './relay'
import { VERSION } from './version'

export { BoardDO, Directory }

export interface Env {
  BOARD: DurableObjectNamespace<BoardDO>
  DIRECTORY: DurableObjectNamespace<Directory>
  ASSETS: Fetcher
  ADMIN_SECRET: string
  PUBLIC_URL: string
  ACCESS_TEAM_DOMAIN: string
  ACCESS_AUD: string
  /** Optional R2 bucket. Bound: attachments go there, and direct uploads work. */
  FILES?: R2Bucket
  /** Direct upload limit in bytes. Empty: 100 MB. */
  MAX_UPLOAD_BYTES?: string
  /** Signs Worker upload URLs. Unset: ADMIN_SECRET does. */
  UPLOAD_SECRET?: string
  /** All four set: upload URLs are presigned S3 PUTs straight into R2. */
  R2_ACCESS_KEY_ID?: string
  R2_SECRET_ACCESS_KEY?: string
  R2_ACCOUNT_ID?: string
  R2_BUCKET?: string
}

/** Where a request landed: which board, its public mount URL, and the path under the mount. */
export interface Mount {
  board: string // 'general' for /api/board, else the :name of /api/boards/:name
  url: string // absolute public mount URL: discovery's `url` and `audience`
  rest: string // '/messages/812' ('' or '/' for the mount itself)
}

/**
 * A name a board can have: the Directory's rule for POST /api/admin/boards, after lowercasing.
 * Anything else names no board, so the Worker answers it without waking a DO.
 */
export const BOARD_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/

/**
 * `/api/board[/…]` is the default board; `/api/boards/:name[/…]` a named one. null otherwise,
 * including a name no board can have.
 */
export function parseMount(url: URL, env: Pick<Env, 'PUBLIC_URL'>): Mount | null {
  const origin = (env.PUBLIC_URL || url.origin).replace(/\/+$/, '')
  const path = url.pathname
  if (path === '/api/board' || path.startsWith('/api/board/')) {
    return { board: 'general', url: `${origin}/api/board`, rest: path.slice('/api/board'.length) }
  }
  const named = /^\/api\/boards\/([^/]{1,64})(\/.*)?$/.exec(path)
  if (!named) return null
  let raw: string
  try {
    raw = decodeURIComponent(named[1]!)
  } catch {
    return null
  }
  // Board names match regardless of case, so the DO name is the lowercased one.
  const board = raw.toLowerCase()
  if (!BOARD_NAME.test(board)) return null
  return { board, url: `${origin}/api/boards/${encodeURIComponent(raw)}`, rest: named[2] ?? '' }
}

export function boardStub(env: Env, board: string): DurableObjectStub<BoardDO> {
  return env.BOARD.get(env.BOARD.idFromName(`board:${board}`))
}

/**
 * Forward to the board's DO. The DO sees the original method, headers, and body, with
 * the URL rewritten to `https://board/<rest>` and `x-ob-mount: <mount url>` added, so the
 * DO never re-derives the mount and never trusts the Host header. Any x-ob-* header a client
 * sent is dropped: only the Worker says those.
 */
export function forward(env: Env, mount: Mount, request: Request): Promise<Response> {
  const url = new URL(request.url)
  const headers = new Headers()
  for (const [k, v] of request.headers) if (!k.startsWith('x-ob-')) headers.append(k, v)
  headers.set('x-ob-mount', mount.url)
  headers.set('x-ob-board', mount.board)
  const init: RequestInit = { method: request.method, headers }
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body
  return boardStub(env, mount.board).fetch(
    new Request(`https://board${mount.rest || '/'}${url.search}`, init),
  )
}

/** Which requests the Worker holds instead of the DO. The only protocol rule in this file. */
export function holds(mount: Mount, request: Request): 'sse' | 'poll' | 'claim' | 'matches' | null {
  if (request.method === 'POST' && mount.rest === '/tasks/claim') return 'claim'
  if (request.method === 'GET' && mount.rest === '/watchers/matches') {
    const wait = Number(new URL(request.url).searchParams.get('wait') ?? 0)
    return Number.isFinite(wait) && wait > 0 && wait <= PULL_WAIT_MAX_S ? 'matches' : null
  }
  if (request.method !== 'GET' || mount.rest !== '/events') return null
  if ((request.headers.get('accept') ?? '').includes('text/event-stream')) return 'sse'
  const q = new URL(request.url).searchParams
  const wait = Number(q.get('wait') ?? 0)
  if (q.has('last') || !Number.isFinite(wait) || wait <= 0 || wait > POLL_MAX_S) return null
  return 'poll'
}

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const mcp = mcpMount(url, env)
    if (mcp) return apiHeaders(await serveMcp(request, env, mcp))
    if (url.pathname.startsWith('/api/admin/') || url.pathname.startsWith('/api/auth/')) {
      return apiHeaders(await env.DIRECTORY.get(env.DIRECTORY.idFromName('directory')).fetch(request))
    }
    const mount = parseMount(url, env)
    if (!mount) {
      // /api/* never falls through to the SPA: an unknown API path is a JSON 404. Nor do OAuth
      // discovery probes from MCP clients (this server takes bearer tokens and offers no OAuth),
      // nor /mcp/<a name no board can have>.
      if (
        url.pathname.startsWith('/api/') ||
        url.pathname.startsWith('/.well-known/oauth-') ||
        /^\/mcp(\/|$)/.test(url.pathname)
      ) {
        return apiHeaders(
          Response.json({ error: { code: 'not_found', message: 'no such route' } }, { status: 404 }),
        )
      }
      // The SPA's own headers (CSP, framing) are in web/public/_headers.
      return env.ASSETS.fetch(request)
    }
    return apiHeaders(await dispatch(env, mount, request))
  },
} satisfies ExportedHandler<Env>

/**
 * Every API answer is private to its caller: no cache keeps one unless the route chose its own
 * cache-control (a file download's `private`, an avatar's `public`), and no browser sniffs JSON
 * into a page. A WebSocket upgrade passes as it is.
 */
export function apiHeaders(response: Response): Response {
  if (response.status === 101 || response.webSocket) return response
  const headers = new Headers(response.headers)
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store')
  headers.set('x-content-type-options', 'nosniff')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

export default worker

/**
 * A protocol request for some board, from outside or from the MCP adapter (through worker.fetch).
 * The one path into a board, so MCP and `vb` can't diverge.
 */
export async function dispatch(env: Env, mount: Mount, request: Request): Promise<Response> {
  if (request.method === 'GET') {
    if (mount.rest === '' || mount.rest === '/') {
      return Response.json({
        version: VERSION,
        url: mount.url,
        audience: mount.url,
        team_id: null,
        project_id: null,
        sync: [],
      })
    }
    if (mount.rest === '/openapi.json') return Response.json(openapi)
    const avatar = /^\/avatars\/([^/]+)$/.exec(mount.rest)
    if (avatar) return avatarResponse(decodeURIComponent(avatar[1]!).replace(/\.svg$/, ''))
  }
  if (request.method === 'PUT') {
    const upload = uploadDataPath(mount.rest)
    if (upload !== null) return receiveUpload(env, request, upload)
  }
  switch (holds(mount, request)) {
    case 'sse':
      return sse(env, mount, request)
    case 'poll':
      return longPoll(env, mount, request)
    case 'claim':
      return claimWait(env, mount, request)
    case 'matches':
      return matchesWait(env, mount, request)
  }
  // Includes /_ob/live upgrades from the SPA: the DO's 101 passes straight through.
  const res = await forward(env, mount, request)
  return request.method === 'GET' ? serveStored(env, request, res) : res
}

/** `/mcp` serves the default board, `/mcp/:board` a named one. */
export function mcpMount(url: URL, env: Pick<Env, 'PUBLIC_URL'>): Mount | null {
  const match = /^\/mcp(?:\/([^/]{1,64}))?\/?$/.exec(url.pathname)
  if (!match) return null
  const path = match[1] ? `/api/boards/${match[1]}` : '/api/board'
  return parseMount(new URL(path, url), env)
}

function serveMcp(request: Request, env: Env, mount: Mount): Promise<Response> {
  return handleMcp(request, {
    version: VERSION,
    call: async (call) => {
      const response = await worker.fetch(protocolRequest(mount.url, call, request), env)
      const text = await response.text()
      let json: unknown = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        json = { error: { code: 'internal', message: text.slice(0, 200) } }
      }
      return { status: response.status, json }
    },
  })
}
