import { exports } from 'cloudflare:workers'

export const ORIGIN = 'https://b.example'
export const MOUNT = `${ORIGIN}/api/board`
const ADMIN = 'test-admin'

let n = 0
/** A unique name per call, so tests don't collide on shared storage. */
export function unique(prefix: string): string {
  n++
  return `${prefix}-${Date.now().toString(36)}-${n}`
}

export function fetchWorker(url: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(url, init))
}

export async function admin(path: string, body?: unknown, token = ADMIN): Promise<Response> {
  return fetchWorker(`${ORIGIN}/api/admin${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** A new person (or bot) and its first token. */
export async function person(
  handle = unique('p'),
  extra: Record<string, unknown> = {},
): Promise<{ token: string; principal: { id: string; handle: string }; tokenId: string }> {
  const res = await admin('/people', { handle, ...extra })
  if (res.status !== 201) throw new Error(`person ${handle}: ${res.status} ${await res.text()}`)
  return res.json()
}

export interface Client {
  token: string
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>
  get<T = any>(path: string, headers?: Record<string, string>): Promise<T>
  post<T = any>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
}

export function client(token: string, mount = MOUNT, base: Record<string, string> = {}): Client {
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetchWorker(`${mount}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...base,
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  const ok = async (res: Response, what: string): Promise<any> => {
    if (!res.ok) throw new Error(`${what}: ${res.status} ${await res.text()}`)
    return res.json()
  }
  return {
    token,
    call,
    get: async (path, headers) => ok(await call('GET', path, undefined, headers), `GET ${path}`),
    post: async (path, body, headers) => ok(await call('POST', path, body, headers), `POST ${path}`),
  }
}

/** The error code and status of a refused call. */
export async function refusal(res: Response): Promise<[number, string]> {
  const body = (await res.json()) as { error?: { code: string } }
  return [res.status, body.error?.code ?? '']
}

/** A live socket into the board, collecting every frame it gets. */
export async function socket(
  token: string,
  query: string,
  headers: Record<string, string> = {},
  mount = MOUNT,
): Promise<{
  frames: string[]
  ws: WebSocket
  until(test: (frames: string[]) => boolean, ms?: number): Promise<void>
}> {
  const res = await fetchWorker(`${mount}/_ob/live?${query}`, {
    headers: { upgrade: 'websocket', authorization: `Bearer ${token}`, origin: ORIGIN, ...headers },
  })
  const ws = res.webSocket
  if (res.status !== 101 || !ws) throw new Error(`live: ${res.status} ${await res.text()}`)
  ws.accept()
  const frames: string[] = []
  const waiting = new Set<() => void>()
  ws.addEventListener('message', (m) => {
    frames.push(typeof m.data === 'string' ? m.data : '<binary>')
    for (const w of waiting) w()
  })
  ws.addEventListener('close', () => {
    for (const w of waiting) w()
  })
  const until = (test: (frames: string[]) => boolean, ms = 5000) =>
    new Promise<void>((done, fail) => {
      const check = () => {
        if (!test(frames)) return
        waiting.delete(check)
        clearTimeout(timer)
        done()
      }
      const timer = setTimeout(() => {
        waiting.delete(check)
        fail(
          new Error(
            `live: gave up after ${ms} ms with ${frames.length} frames: ${frames.slice(-3).join(' | ')}`,
          ),
        )
      }, ms)
      waiting.add(check)
      check()
    })
  return { frames, ws, until }
}

/** Reads an SSE body until `test` holds, then cancels it. */
export async function readSse(res: Response, test: (text: string) => boolean, ms = 5000): Promise<string> {
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let text = ''
  const deadline = Date.now() + ms
  try {
    while (!test(text)) {
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`sse: gave up with ${JSON.stringify(text.slice(-300))}`)
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, fail) =>
          setTimeout(() => fail(new Error(`sse: no chunk in ${ms} ms: ${text}`)), left),
        ),
      ])
      if (next.done) break
      text += dec.decode(next.value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return text
}
