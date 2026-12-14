/**
 * Direct uploads: where a client PUTs a file over 4 MB, so its bytes skip the board's DO.
 *
 *   R2 S3 credentials set   a presigned PutObject URL straight into R2 (sigv4.ts). Bytes never
 *                           touch the Worker.
 *   otherwise               a URL on this Worker, `PUT <mount>/attachments/uploads/:id/data?…`,
 *                           HMAC-signed over key, id, size, type, sha256 and expiry. The Worker
 *                           checks it and streams the body into FILES. Cloudflare caps a request
 *                           body at 100 MB on the free plan, so that's this mode's ceiling.
 *
 * No FILES binding, or no secret to sign with: no direct uploads (501 no_direct_uploads).
 */

import { errorResponse, HttpError } from '../protocol/wire'
import { presignR2Put, type R2Credentials } from './sigv4'

/** The protocol's limit for a direct upload. MAX_UPLOAD_BYTES changes it. */
export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024
/** How long an upload URL works. */
export const UPLOAD_TTL_MS = 60 * 60 * 1000
/** An unfinished upload's row and bytes go this long after its URL expired: a PUT may still be landing. */
export const UPLOAD_GRACE_MS = 60 * 60 * 1000

export interface StorageEnv {
  FILES?: R2Bucket
  MAX_UPLOAD_BYTES?: string | number
  UPLOAD_SECRET?: string
  ADMIN_SECRET?: string
  R2_ACCESS_KEY_ID?: string
  R2_SECRET_ACCESS_KEY?: string
  R2_ACCOUNT_ID?: string
  R2_BUCKET?: string
}

export function maxUploadBytes(env: StorageEnv): number {
  const n = Number(env.MAX_UPLOAD_BYTES || Number.NaN)
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_MAX_UPLOAD_BYTES
}

export function r2Credentials(env: StorageEnv): R2Credentials | null {
  const {
    R2_ACCESS_KEY_ID: id,
    R2_SECRET_ACCESS_KEY: secret,
    R2_ACCOUNT_ID: account,
    R2_BUCKET: bucket,
  } = env
  return id && secret && account && bucket
    ? { accessKeyId: id, secretAccessKey: secret, accountId: account, bucket }
    : null
}

const uploadSecret = (env: StorageEnv): string | null => env.UPLOAD_SECRET || env.ADMIN_SECRET || null

export interface UploadRequest {
  /** The board's public mount URL. */
  mount: string
  id: string
  key: string
  size: number
  type: string
  /** Base64, as the client sent it. */
  sha256?: string
  expiresAt: number
}

export interface UploadTicket {
  url: string
  headers: Record<string, string>
}

export type Signer = (upload: UploadRequest) => Promise<UploadTicket>

/** How this deployment signs upload URLs, or null when it takes no direct uploads. */
export function uploadSigner(env: StorageEnv): Signer | null {
  if (!env.FILES) return null
  const creds = r2Credentials(env)
  if (creds) {
    return (u) =>
      presignR2Put(creds, u, new Date(), Math.max(1, Math.round((u.expiresAt - Date.now()) / 1000)))
  }
  const secret = uploadSecret(env)
  if (!secret) return null
  return async (u) => {
    const query = new URLSearchParams({
      key: u.key,
      size: String(u.size),
      type: u.type,
      exp: String(u.expiresAt),
    })
    if (u.sha256) query.set('sha256', u.sha256)
    query.set('sig', await signature(secret, u))
    return {
      url: `${u.mount}/attachments/uploads/${encodeURIComponent(u.id)}/data?${query}`,
      headers: { 'content-type': u.type },
    }
  }
}

const enc = new TextEncoder()

/** The HMAC key, derived from the secret so an upload signature is never an admin credential. */
async function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const derived = await crypto.subtle.sign('HMAC', base, enc.encode('open-board upload url key v1'))
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, [usage])
}

const signed = (u: Omit<UploadRequest, 'mount'>) =>
  enc.encode(['open-board upload v1', u.key, u.id, u.size, u.type, u.expiresAt, u.sha256 ?? ''].join('\n'))

const b64url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

function unb64(text: string): Uint8Array | null {
  try {
    const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
    return Uint8Array.from(raw, (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

async function signature(secret: string, u: UploadRequest): Promise<string> {
  return b64url(await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), signed(u)))
}

/** Constant-time: crypto.subtle.verify compares the MAC itself. */
async function verify(secret: string, u: Omit<UploadRequest, 'mount'>, sig: string): Promise<boolean> {
  const mac = unb64(sig)
  return mac !== null && crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), mac, signed(u))
}

/** `/attachments/uploads/:id/data` under a mount: the upload's ID, else null. */
export function uploadDataPath(rest: string): string | null {
  const m = /^\/attachments\/uploads\/([^/]+)\/data$/.exec(rest)
  if (!m) return null
  try {
    return decodeURIComponent(m[1]!)
  } catch {
    return null
  }
}

const fail = (status: number, code: ConstructorParameters<typeof HttpError>[1], message: string) =>
  errorResponse(new HttpError(status, code, message))

/**
 * The Worker's end of a Worker-signed upload: checks the signature and expiry, then streams the
 * body into FILES through a FixedLengthStream (R2 needs the length; it also refuses a body of any
 * other size). Nothing is buffered. R2 checks the SHA-256 when the start sent one, and refuses to
 * replace an object, so a URL fills its key once.
 */
export async function receiveUpload(env: StorageEnv, request: Request, id: string): Promise<Response> {
  const secret = uploadSecret(env)
  if (!env.FILES || !secret || r2Credentials(env)) {
    return fail(501, 'no_direct_uploads', 'this board takes no uploads at this URL')
  }
  const q = new URL(request.url).searchParams
  const key = q.get('key') ?? ''
  const type = q.get('type') ?? ''
  const size = Number(q.get('size'))
  const expiresAt = Number(q.get('exp'))
  const sha256 = q.get('sha256') ?? undefined
  const ok =
    key !== '' &&
    Number.isSafeInteger(size) &&
    size > 0 &&
    Number.isSafeInteger(expiresAt) &&
    (await verify(secret, { id, key, size, type, expiresAt, sha256 }, q.get('sig') ?? ''))
  if (!ok) return fail(403, 'forbidden', 'this upload URL is not one the board signed')
  if (Date.now() > expiresAt)
    return fail(403, 'forbidden', 'this upload URL has expired: start the upload again')
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > size) {
    return fail(413, 'too_large', `this upload is ${size} bytes, and the body is ${declared}`)
  }
  if (declared !== null && Number(declared) !== size) {
    return fail(400, 'size_mismatch', `this upload is ${size} bytes, and the body is ${declared}`)
  }
  if (!request.body) return fail(400, 'size_mismatch', `this upload is ${size} bytes, and the body is empty`)
  const digest = sha256 ? unb64(sha256) : null
  if (sha256 && digest?.byteLength !== 32) return fail(400, 'invalid_request', 'sha256 is not a SHA-256')
  let stored: R2Object | null
  try {
    stored = await env.FILES.put(key, request.body.pipeThrough(new FixedLengthStream(size)), {
      httpMetadata: { contentType: type },
      onlyIf: { etagDoesNotMatch: '*' },
      ...(digest ? { sha256: digest } : {}),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/sha-?256|checksum|digest/i.test(message)) {
      return fail(400, 'invalid_request', "the bytes don't match the upload's sha256")
    }
    return fail(400, 'size_mismatch', `this upload is ${size} bytes, and the body was not: ${message}`)
  }
  if (!stored) return fail(409, 'duplicate_id', 'this upload already has its bytes')
  return new Response(null, { status: 200, headers: { etag: stored.httpEtag } })
}
