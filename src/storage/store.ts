/**
 * Where attachment bytes live. Two stores behind one interface:
 *
 *   SqlStore  the board's own SQLite, 1 MiB chunks (a SQLite value caps at 2 MB). No R2 needed.
 *   R2Store   the optional FILES R2 binding. With it bound, every new attachment goes there.
 *
 * Keys: SqlStore uses the attachment ID; R2Store keys are `attachments/<board DO id>/<id>`.
 * Byte serving (Range, safe headers) is here too, shared by the DO (SQLite) and the Worker (R2).
 */

export interface ByteRange {
  offset: number
  length: number
}

export interface PutOptions {
  /** Media type, kept as the object's content-type. */
  type: string
  /** Hex SHA-256 the store checks the bytes against. */
  sha256?: string
  /** Refuse to replace an object already at the key: put answers null. */
  ifAbsent?: boolean
}

/** A Blob when the store holds the bytes in memory anyway: its length is known to the response. */
export type FileBody = ReadableStream<Uint8Array> | Blob

export interface FileStore {
  /** A stream needs a known length (FixedLengthStream or a request with content-length). */
  put(key: string, data: Uint8Array | ReadableStream, options: PutOptions): Promise<{ size: number } | null>
  /** The bytes, or `range` of them. null when there's no object. */
  get(key: string, range?: ByteRange): Promise<FileBody | null>
  head(key: string): Promise<{ size: number } | null>
  delete(keys: string[]): Promise<void>
}

export const CHUNK_BYTES = 1024 * 1024

/** Owns table attachment_chunks. Synchronous underneath, so its writes join the caller's. */
export class SqlStore implements FileStore {
  constructor(private sql: SqlStorage) {}

  async put(key: string, data: Uint8Array | ReadableStream): Promise<{ size: number }> {
    if (!(data instanceof Uint8Array)) throw new Error('SqlStore takes bytes, not a stream')
    const chunks = Math.ceil(data.byteLength / CHUNK_BYTES)
    for (let n = 0; n < chunks; n++) {
      this.sql.exec(
        'INSERT INTO attachment_chunks (attachment_id, n, bytes) VALUES (?, ?, ?)',
        key,
        n,
        data.subarray(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES),
      )
    }
    return { size: data.byteLength }
  }

  /** Reads only the chunks the range covers. */
  async get(key: string, range?: ByteRange): Promise<FileBody | null> {
    const first = range ? Math.floor(range.offset / CHUNK_BYTES) : 0
    const last = range ? Math.floor((range.offset + range.length - 1) / CHUNK_BYTES) : Number.MAX_SAFE_INTEGER
    const rows = this.sql
      .exec<{ n: number; bytes: ArrayBuffer }>(
        'SELECT n, bytes FROM attachment_chunks WHERE attachment_id = ? AND n BETWEEN ? AND ? ORDER BY n',
        key,
        first,
        last,
      )
      .toArray()
    if (rows.length === 0) return null
    let blob = new Blob(rows.map((r) => new Uint8Array(r.bytes)))
    if (range) {
      const start = range.offset - first * CHUNK_BYTES
      blob = blob.slice(start, start + range.length)
    }
    return blob
  }

  async head(key: string): Promise<{ size: number } | null> {
    const row = this.sql
      .exec<{ size: number | null }>(
        'SELECT SUM(length(bytes)) AS size FROM attachment_chunks WHERE attachment_id = ?',
        key,
      )
      .one()
    return row.size === null ? null : { size: row.size }
  }

  async delete(keys: string[]): Promise<void> {
    for (const key of keys) this.sql.exec('DELETE FROM attachment_chunks WHERE attachment_id = ?', key)
  }
}

export class R2Store implements FileStore {
  constructor(private bucket: R2Bucket) {}

  async put(
    key: string,
    data: Uint8Array | ReadableStream,
    options: PutOptions,
  ): Promise<{ size: number } | null> {
    const object = await this.bucket.put(key, data, {
      httpMetadata: { contentType: options.type },
      ...(options.sha256 ? { sha256: options.sha256 } : {}),
      ...(options.ifAbsent ? { onlyIf: { etagDoesNotMatch: '*' } } : {}),
    })
    return object ? { size: object.size } : null
  }

  async get(key: string, range?: ByteRange): Promise<FileBody | null> {
    const object = await this.bucket.get(key, range ? { range } : {})
    return object && 'body' in object ? object.body : null
  }

  async head(key: string): Promise<{ size: number } | null> {
    const object = await this.bucket.head(key)
    return object ? { size: object.size } : null
  }

  async delete(keys: string[]): Promise<void> {
    // R2 deletes at most 1000 keys per call.
    for (let i = 0; i < keys.length; i += 1000) await this.bucket.delete(keys.slice(i, i + 1000))
  }
}

/**
 * One `bytes=` range of a file `size` long: null to serve it whole (no header, another unit, or
 * several ranges, which RFC 9110 lets a server ignore), 'unsatisfiable' for 416.
 */
export function parseRange(header: string | null, size: number): ByteRange | 'unsatisfiable' | null {
  if (!header) return null
  const m = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header.trim())
  if (!m) return null
  const [, a, b] = m
  if (a === '' && b === '') return null
  if (a === '') {
    const suffix = Number(b)
    if (suffix === 0) return 'unsatisfiable'
    const length = Math.min(suffix, size)
    return { offset: size - length, length }
  }
  const start = Number(a)
  if (start >= size) return 'unsatisfiable'
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1)
  if (end < start) return null
  return { offset: start, length: end - start + 1 }
}

export interface FileMeta {
  name: string
  type: string
  size: number
}

/** Shown inline only when a browser can't run it: everything else downloads. */
const INLINE = /^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm)|text\/plain)$/

/** What every download carries, whole or ranged. */
export function fileHeaders(file: FileMeta): Headers {
  const disposition = INLINE.test(file.type) ? 'inline' : 'attachment'
  return new Headers({
    'content-type': file.type,
    'content-disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    'content-security-policy': "sandbox; default-src 'none'",
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, max-age=31536000, immutable',
    'accept-ranges': 'bytes',
  })
}

/**
 * GET of a stored file: 200 whole, 206 for one satisfiable range, 416 for none. `open` reads
 * the bytes (or a range) from the store; null means they're gone, and the answer is null too.
 */
export async function serveFile(
  file: FileMeta,
  rangeHeader: string | null,
  open: (range?: ByteRange) => Promise<FileBody | null>,
): Promise<Response | null> {
  const headers = fileHeaders(file)
  const range = parseRange(rangeHeader, file.size)
  if (range === 'unsatisfiable') {
    headers.set('content-range', `bytes */${file.size}`)
    headers.delete('content-type')
    return new Response(null, { status: 416, headers })
  }
  const body = await open(range ?? undefined)
  if (!body) return null
  if (!range) {
    headers.set('content-length', String(file.size))
    return new Response(body, { status: 200, headers })
  }
  headers.set('content-length', String(range.length))
  headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`)
  return new Response(body, { status: 206, headers })
}
