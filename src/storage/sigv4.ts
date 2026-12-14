/**
 * AWS Signature Version 4, query-string form (presigned URLs), on WebCrypto. Just enough for one
 * R2 PutObject URL: R2's S3 endpoint takes SigV4 with region `auto`.
 */

const enc = new TextEncoder()

/** RFC 3986 percent-encoding, as SigV4 wants it: only A-Z a-z 0-9 - . _ ~ stay. */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return crypto.subtle.sign('HMAC', k, enc.encode(data))
}

const sha256Hex = async (data: string) => hex(await crypto.subtle.digest('SHA-256', enc.encode(data)))

export interface PresignInput {
  method: string
  /** Scheme, host and path. The path's segments are encoded here, so pass them raw. */
  url: string
  /** Lowercase names. `host` is added from `url`. */
  headers: Record<string, string>
  accessKeyId: string
  secretAccessKey: string
  region: string
  service: string
  date: Date
  expiresIn: number
}

/** The URL with X-Amz-* query parameters. Every header in `headers` is signed. */
export async function presign(input: PresignInput): Promise<string> {
  const url = new URL(input.url)
  const amzDate = input.date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const day = amzDate.slice(0, 8)
  const scope = `${day}/${input.region}/${input.service}/aws4_request`
  const headers: Record<string, string> = { ...input.headers, host: url.host }
  const names = Object.keys(headers)
    .map((h) => h.toLowerCase())
    .sort()
  const signedHeaders = names.join(';')
  const query: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${input.accessKeyId}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(input.expiresIn)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ]
  const canonicalQuery = query
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
    .sort()
    .join('&')
  const path = decodeURIComponent(url.pathname).split('/').map(uriEncode).join('/')
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const canonicalHeaders = names.map((h) => `${h}:${lower[h]!.trim().replace(/\s+/g, ' ')}\n`).join('')
  const canonicalRequest = [
    input.method,
    path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n')
  let key = await hmac(enc.encode(`AWS4${input.secretAccessKey}`), day)
  for (const part of [input.region, input.service, 'aws4_request']) key = await hmac(key, part)
  const signature = hex(await hmac(key, toSign))
  return `${url.origin}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`
}

export interface R2Credentials {
  accountId: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
}

/**
 * A PUT URL into R2 for one object: that key, exactly `size` bytes of `type`, only if nothing is
 * there yet (If-None-Match: *), until `expiresIn` seconds from `now`. `headers` are the ones the
 * uploader sends; it sends content-length itself.
 */
export async function presignR2Put(
  creds: R2Credentials,
  object: { key: string; size: number; type: string },
  now: Date,
  expiresIn: number,
): Promise<{ url: string; headers: Record<string, string> }> {
  const headers = { 'content-type': object.type, 'if-none-match': '*' }
  const url = await presign({
    method: 'PUT',
    url: `https://${creds.accountId}.r2.cloudflarestorage.com/${creds.bucket}/${object.key}`,
    headers: { ...headers, 'content-length': String(object.size) },
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    region: 'auto',
    service: 's3',
    date: now,
    expiresIn,
  })
  return { url, headers }
}
