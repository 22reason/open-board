/** Plain protocol HTTP. The session cookie authenticates; nothing here holds a token. */

export const DEFAULT_BOARD = 'general'

export function mountOf(board: string): string {
  return board === DEFAULT_BOARD ? '/api/board' : `/api/boards/${encodeURIComponent(board)}`
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
  /** Network failures, 5xx and 429 are worth retrying with the same idempotency key. */
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export interface Transport {
  get<T>(path: string, query?: Record<string, string | string[] | number | undefined>): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
}

export function qs(query?: Record<string, string | string[] | number | undefined>): string {
  if (!query) return ''
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue
    if (Array.isArray(v)) for (const x of v) p.append(k, x)
    else p.append(k, String(v))
  }
  const s = p.toString()
  return s ? `?${s}` : ''
}

export async function call<T>(f: Fetch, url: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await f(url, { credentials: 'same-origin', ...init })
  } catch (e) {
    throw new ApiError(0, 'network', e instanceof Error ? e.message : 'network error')
  }
  const type = res.headers.get('content-type') ?? ''
  const body = type.includes('json') ? await res.json().catch(() => null) : null
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } } | null)?.error
    throw new ApiError(
      res.status,
      err?.code ?? `http_${res.status}`,
      err?.message ?? res.statusText ?? 'request failed',
    )
  }
  return body as T
}

/** A transport bound to one board's mount. */
export function transport(mount: string, f: Fetch = (i, o) => fetch(i, o)): Transport {
  return {
    get: (path, query) => call(f, mount + path + qs(query)),
    post: (path, body) =>
      call(f, mount + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      }),
  }
}

export const session = {
  login: (token: string, f: Fetch = fetch) =>
    call<unknown>(f, '/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    }),
  logout: (f: Fetch = fetch) => call<unknown>(f, '/api/auth/logout', { method: 'POST' }),
}

/** Board names from the admin list. Non-admins get 403: they see the boards they've visited. */
export async function listBoards(f: Fetch = fetch): Promise<string[]> {
  const body = await call<{ boards?: unknown[] } | unknown[]>(f, '/api/admin/boards')
  const list = Array.isArray(body) ? body : (body.boards ?? [])
  return list
    .map((b) => (typeof b === 'string' ? b : (b as { name?: string }).name))
    .filter((b): b is string => typeof b === 'string')
}
