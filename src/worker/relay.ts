/**
 * Holding requests in the Worker, so the DO can hibernate.
 *
 * Why here: a Worker invocation on the free plan is billed by CPU, not wall time, and an
 * idle streaming response burns no CPU. A DO is billed by wall time while any request is
 * open in it, unless the only thing open is a hibernatable WebSocket. So every wait is a
 * Worker request holding a live socket (protocol/live.ts) the DO accepted with hibernation.
 * The DO wakes only to commit a write, and pushes pre-rendered frames as part of that turn.
 *
 * Cost per wait: 1 Worker request + 1 DO request (the upgrade), zero DO duration while idle.
 */

import { LIVE_PATH, POLL_MAX_S, SSE_MAX_MS, SSE_PING_MS } from '../protocol/live'
import { errorResponse, HttpError, readTextCapped } from '../protocol/wire'
import { boardStub, type Env, forward, type Mount } from './index'

/** Headers a live socket carries over from the request it holds. */
const CARRIED = [
  'authorization',
  'cookie',
  'origin',
  'x-board-profile',
  'x-board-can',
  'x-board-scope',
  'last-event-id',
  'cf-access-jwt-assertion',
]

/**
 * Open the live socket. Returns the DO's error response as-is when it refused (401/400/404),
 * so errors are identical to a plain GET /events.
 */
export async function openLive(
  env: Env,
  mount: Mount,
  request: Request,
  mode: 'sse' | 'poll' | 'matches',
  query: URLSearchParams,
): Promise<{ socket: WebSocket } | { refused: Response }> {
  const url = new URL(`https://board${LIVE_PATH}`)
  for (const [k, v] of query) url.searchParams.append(k, v)
  url.searchParams.set('mode', mode)
  const headers = new Headers({
    upgrade: 'websocket',
    'x-ob-mount': mount.url,
    'x-ob-board': mount.board,
    'x-ob-held': '1',
  })
  for (const name of CARRIED) {
    const value = request.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  const res = await boardStub(env, mount.board).fetch(url, { headers })
  const socket = res.webSocket
  if (res.status !== 101 || !socket) return { refused: res }
  socket.accept()
  return { socket }
}

/**
 * GET /events with `accept: text/event-stream`.
 * Writes every DO chunk verbatim, adds `: ping` every 15 s, ends at 280 s (the client reconnects
 * with Last-Event-ID, which the DO honors when `after` is absent). Ends early if the DO closes.
 */
export async function sse(env: Env, mount: Mount, request: Request): Promise<Response> {
  const opened = await openLive(env, mount, request, 'sse', new URL(request.url).searchParams)
  if ('refused' in opened) return opened.refused
  const { socket } = opened
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const enc = new TextEncoder()
  let done = false
  const write = (text: string) => {
    if (!done) writer.write(enc.encode(text)).catch(stop)
  }
  const ping = setInterval(() => {
    write(': ping\n\n')
    // Keeps the socket alive through proxies; the DO answers it without waking.
    try {
      socket.send('ping')
    } catch {}
  }, SSE_PING_MS)
  const timer = setTimeout(stop, SSE_MAX_MS)
  function stop() {
    if (done) return
    done = true
    clearInterval(ping)
    clearTimeout(timer)
    try {
      socket.close(1000, 'done')
    } catch {}
    writer.close().catch(() => {})
  }
  socket.addEventListener('message', (m) => {
    if (typeof m.data === 'string' && m.data !== 'pong') write(m.data)
  })
  socket.addEventListener('close', stop)
  socket.addEventListener('error', stop)
  request.signal?.addEventListener('abort', stop)
  return new Response(readable, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
  })
}

/**
 * GET /events?wait=N (no SSE): `{ events, cursor }`.
 * The DO scans up to 200 events after `after` in the accept turn. Matches: it sends `R` at once.
 * None: it parks the socket and sends `C<cursor>`, then one per non-matching commit, and `R` on the
 * first match. At the deadline the Worker answers `{ events: [], cursor: <last C> }` itself.
 */
export async function longPoll(env: Env, mount: Mount, request: Request): Promise<Response> {
  const query = new URLSearchParams(new URL(request.url).searchParams)
  const wait = Math.min(Number(query.get('wait')), POLL_MAX_S)
  query.delete('wait')
  const opened = await openLive(env, mount, request, 'poll', query)
  if ('refused' in opened) return opened.refused
  const { socket } = opened
  return new Promise<Response>((resolve) => {
    let cursor: string | null = null
    let settled = false
    const finish = (response: Response) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(keepalive)
      try {
        socket.close(1000, 'done')
      } catch {}
      resolve(response)
    }
    const empty = () =>
      cursor === null
        ? Response.json(
            { error: { code: 'unavailable', message: 'the board closed the wait early: try again' } },
            { status: 503 },
          )
        : Response.json({ events: [], cursor })
    const timer = setTimeout(() => finish(empty()), wait * 1000)
    const keepalive = setInterval(() => {
      try {
        socket.send('ping')
      } catch {}
    }, SSE_PING_MS)
    socket.addEventListener('message', (m) => {
      if (typeof m.data !== 'string') return
      if (m.data.startsWith('R')) {
        finish(new Response(m.data.slice(1), { headers: { 'content-type': 'application/json' } }))
      } else if (m.data.startsWith('C')) {
        cursor = m.data.slice(1)
      }
    })
    socket.addEventListener('close', () => finish(empty()))
    socket.addEventListener('error', () => finish(empty()))
    request.signal?.addEventListener('abort', () => finish(empty()))
  })
}

/**
 * POST /tasks/claim with `wait` (0 < wait <= 300). The DO never holds it: the Worker asks the DO
 * once without `wait`. A task: done. None: the DO answers `{ task: null }` and its head in
 * x-ob-cursor, and the Worker parks a poll socket on `board.task=ready` in the channel after that
 * cursor. A match (or the socket closing) means ask again; the deadline answers `{ task: null }`.
 */
/** A claim's body: a channel, a lease, a wait, a token and up to 32 owners. Read here, before the DO. */
const CLAIM_BODY_MAX = 64 * 1024

export async function claimWait(env: Env, mount: Mount, request: Request): Promise<Response> {
  let raw: string
  try {
    raw = await readTextCapped(request, CLAIM_BODY_MAX)
  } catch (error) {
    if (error instanceof HttpError) return errorResponse(error)
    throw error
  }
  let body: Record<string, unknown>
  try {
    body = JSON.parse(raw)
  } catch {
    return forward(env, mount, rebuilt(request, raw))
  }
  const wait = body !== null && typeof body === 'object' && typeof body.wait === 'number' ? body.wait : 0
  if (!(wait > 0 && wait <= POLL_MAX_S)) {
    return forward(env, mount, rebuilt(request, raw))
  }
  const { wait: _, ...rest } = body
  const once = JSON.stringify(rest)
  const deadline = Date.now() + wait * 1000
  for (;;) {
    const res = await forward(env, mount, rebuilt(request, once))
    const cursor = res.headers.get('x-ob-cursor')
    if (res.status !== 200 || cursor === null) return res
    const left = deadline - Date.now()
    if (left <= 0) return res
    const query = new URLSearchParams({ after: cursor, label: 'board.task=ready' })
    if (typeof body.channel === 'string') query.set('channel', body.channel)
    const woke = await park(env, mount, request, query, left)
    if (woke === 'refused' || woke === 'timeout') return res
    // A socket the DO closed at once must not turn into a tight loop of claims.
    if (woke === 'closed') await new Promise((r) => setTimeout(r, Math.min(1000, deadline - Date.now())))
  }
}

/**
 * GET /watchers/matches with `wait` (0 < wait <= 25). Like a claim's wait: the Worker asks the DO
 * without `wait`. Matches, or an error: done. None: it parks a `matches` socket, which the DO
 * answers when a write matches one of the caller's watchers or an ack frees a thread's next
 * match, and asks again. A match whose lease or retry wait ends (`x-ob-next`) is asked for then.
 */
export async function matchesWait(env: Env, mount: Mount, request: Request): Promise<Response> {
  const url = new URL(request.url)
  const wait = Number(url.searchParams.get('wait'))
  url.searchParams.delete('wait')
  const once = new Request(url, { method: 'GET', headers: request.headers, signal: request.signal })
  const deadline = Date.now() + wait * 1000
  for (;;) {
    const res = await forward(env, mount, once)
    if (res.status !== 200 || res.headers.get('x-ob-pulled') !== '0') return res
    const now = Date.now()
    const next = Number(res.headers.get('x-ob-next') ?? Number.POSITIVE_INFINITY)
    if (deadline - now <= 0) return res
    // At least 50 ms, so a clock a little behind the DO's can't spin.
    const left = Math.max(50, Math.min(deadline, next) - now)
    const woke = await park(env, mount, request, new URLSearchParams(), left, 'matches')
    if (woke === 'refused') return res
    if (request.signal?.aborted) return res
    if (woke === 'closed') await new Promise((r) => setTimeout(r, Math.min(1000, deadline - Date.now())))
  }
}

function rebuilt(request: Request, body: string): Request {
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  return new Request(request.url, { method: request.method, headers, body, signal: request.signal })
}

/** Wait on a poll socket until a matching event, the socket closing, or `ms`. */
async function park(
  env: Env,
  mount: Mount,
  request: Request,
  query: URLSearchParams,
  ms: number,
  mode: 'poll' | 'matches' = 'poll',
): Promise<'event' | 'closed' | 'timeout' | 'refused'> {
  const opened = await openLive(env, mount, request, mode, query)
  if ('refused' in opened) return 'refused'
  const { socket } = opened
  return new Promise((resolve) => {
    let settled = false
    const finish = (why: 'event' | 'closed' | 'timeout') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(keepalive)
      try {
        socket.close(1000, 'done')
      } catch {}
      resolve(why)
    }
    const timer = setTimeout(() => finish('timeout'), ms)
    const keepalive = setInterval(() => {
      try {
        socket.send('ping')
      } catch {}
    }, SSE_PING_MS)
    socket.addEventListener('message', (m) => {
      if (typeof m.data === 'string' && m.data.startsWith('R')) finish('event')
    })
    socket.addEventListener('close', () => finish('closed'))
    socket.addEventListener('error', () => finish('closed'))
    request.signal?.addEventListener('abort', () => finish('timeout'))
  })
}
