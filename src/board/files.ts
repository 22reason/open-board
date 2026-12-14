/**
 * Attachments. Owns tables: attachments, uploads (and, through SqlStore, attachment_chunks).
 * message_files (which message carries which file) belongs to messages.ts.
 *
 * Where bytes go (../storage/store.ts):
 *   - no FILES binding: the board's SQLite, 4 MB at most per file, no direct uploads (501).
 *   - FILES bound: R2, every new file, small ones included. A row's r2_key says which; rows
 *     from before R2 was bound stay in SQLite and keep working.
 *
 * Direct uploads (R2 only, up to MAX_UPLOAD_BYTES): start records an `uploads` row and signs a
 * URL (../storage/uploads.ts) the client PUTs to without the board; finish checks the object's
 * size with head and turns the row into an attachment under the same ID. Unfinished uploads go
 * with their bytes on the alarm, UPLOAD_GRACE_MS after their URL expired.
 *
 * R2 downloads leave the DO: download() answers an internal `x-ob-file` response, and the Worker
 * streams the object (worker/files.ts), so a 100 MB read costs the DO no wall time.
 */

import { HttpError, type WireAttachment } from '../protocol/wire'
import { type FileStore, SqlStore, serveFile } from '../storage/store'
import { DEFAULT_MAX_UPLOAD_BYTES, type Signer, UPLOAD_GRACE_MS, UPLOAD_TTL_MS } from '../storage/uploads'
import type { Caller } from './auth'

/** An upload in one request. Above it a client uses a direct upload. */
export const MAX_BYTES = 4 * 1024 * 1024
export const MAX_FILES = 10

export type AttachmentRecord = WireAttachment

/** Invisible formatting (bidi overrides, zero-width) and line and paragraph separators. */
const INVISIBLE = /[\p{Cf}\u2028\u2029]/u

/** `shot.png`, as the board stores a name: no paths, no control characters. */
export function fileName(name: string | null | undefined): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? ''
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it strips
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '')
  return clean.trim().slice(0, 255) || 'file'
}

/** `image/png`, or `application/octet-stream` when the header isn't a media type. */
export function mediaType(type: string | null | undefined): string {
  const value = (type ?? '').split(';')[0]!.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(value) && value.length <= 255
    ? value
    : 'application/octet-stream'
}

/** A name the board keeps, else 400 invalid_attachment. */
function checkedName(raw: string | null | undefined): string {
  const name = fileName(raw)
  if (name.startsWith('.')) {
    throw new HttpError(
      400,
      'invalid_attachment',
      `attachment names can't start with a dot: ${JSON.stringify(name)}`,
    )
  }
  if (INVISIBLE.test(name)) {
    throw new HttpError(
      400,
      'invalid_attachment',
      `attachment names can't hold invisible formatting characters: ${JSON.stringify(name)}`,
    )
  }
  return name
}

/** 128 random bits, base64url, never starting with `-` (a command line reads that as a flag). */
function attachmentId(): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const id = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    if (!id.startsWith('-')) return id
  }
}

const notFound = (id: string) => new HttpError(404, 'attachment_not_found', `no attachment: ${id}`)
const mb = (n: number) => `${Math.floor(n / 1024 / 1024)} MB`

/** The internal header a DO download answers with when the bytes are in R2. Only the Worker reads it. */
export const FILE_HEADER = 'x-ob-file'

export interface StoredFile {
  key: string
  name: string
  type: string
  size: number
}

interface AttachmentRow {
  id: string
  uploader: string
  name: string
  type: string
  size: number
  chunks: number
  r2_key: string | null
  [key: string]: SqlStorageValue
}

interface UploadRow {
  id: string
  uploader: string
  name: string
  type: string
  size: number
  r2_key: string
  expires_at: number
  [key: string]: SqlStorageValue
}

export interface FilesOptions {
  /** R2 when FILES is bound, else null: files stay in SQLite. */
  r2: FileStore | null
  /** R2 keys are `<prefix>/<attachment id>`. */
  prefix: string
  /** Signs direct upload URLs. null: 501 no_direct_uploads. */
  signer: Signer | null
  maxUploadBytes: number
  /** An upload started: the alarm may need to come sooner. */
  changed(): void
}

export interface UploadStart {
  name?: string | null
  type?: string | null
  size: number
  sha256?: string
}

export class Files {
  private sqlStore: SqlStore
  private options: FilesOptions

  constructor(
    private sql: SqlStorage,
    options: Partial<FilesOptions> = {},
  ) {
    this.sqlStore = new SqlStore(sql)
    this.options = {
      r2: null,
      prefix: 'attachments',
      signer: null,
      maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
      changed: () => {},
      ...options,
    }
  }

  get directUploads(): boolean {
    return this.options.signer !== null && this.options.r2 !== null
  }

  private canUpload(caller: Caller): void {
    if (!caller.access.anywhere('post') && !caller.access.anywhere('sync')) {
      throw new HttpError(403, 'forbidden', "this token can't post anywhere, so it can't upload")
    }
  }

  private tooLarge(): HttpError {
    return new HttpError(
      413,
      'too_large',
      this.directUploads
        ? `a file in one request is at most 4 MB: bigger goes as a direct upload, up to ${mb(this.options.maxUploadBytes)}`
        : 'a file here is at most 4 MB: this board takes no direct uploads',
    )
  }

  /**
   * POST /attachments. Body is the file; content-type its type, x-board-filename its URI-encoded
   * name. Needs post somewhere. Empty -> 400. > 4 MB -> 413 too_large, from content-length first,
   * then while reading. Reads the body fully (4 MB at most), then stores it in R2 or SQLite.
   */
  async upload(caller: Caller, request: Request): Promise<{ attachment: AttachmentRecord }> {
    this.canUpload(caller)
    const header = request.headers.get('x-board-filename')
    let raw: string | null = null
    try {
      raw = header === null ? null : decodeURIComponent(header)
    } catch {
      throw new HttpError(400, 'invalid_request', 'x-board-filename is not URI-encoded')
    }
    const name = checkedName(raw)
    const declared = Number(request.headers.get('content-length') ?? Number.NaN)
    if (Number.isFinite(declared) && declared > MAX_BYTES) throw this.tooLarge()
    const data = await readCapped(request, MAX_BYTES, () => this.tooLarge())
    if (data.byteLength === 0) throw new HttpError(400, 'invalid_request', 'the file is empty')
    const record: AttachmentRecord = {
      id: attachmentId(),
      name,
      type: mediaType(request.headers.get('content-type')),
      size: data.byteLength,
    }
    const { r2, prefix } = this.options
    const key = r2 ? `${prefix}/${record.id}` : null
    if (r2) await r2.put(key!, data, { type: record.type })
    else await this.sqlStore.put(record.id, data)
    this.insert(record, caller.principal.id, key, r2 ? 0 : Math.ceil(data.byteLength / (1024 * 1024)))
    return { attachment: record }
  }

  private insert(record: AttachmentRecord, uploader: string, key: string | null, chunks: number): void {
    this.sql.exec(
      'INSERT INTO attachments (id, uploader, name, type, size, chunks, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      record.id,
      uploader,
      record.name,
      record.type,
      record.size,
      chunks,
      key,
      Date.now(),
    )
  }

  /**
   * GET /attachments/:id. Its uploader, or anyone who reads a live message carrying it. A deleted
   * message drops its files, so only the uploader reads those. Else 404 attachment_not_found.
   * Honors one `Range`. A file in R2 comes back as an empty response with FILE_HEADER, which the
   * Worker serves.
   */
  async download(caller: Caller, id: string, range: string | null): Promise<Response> {
    const row = this.sql.exec<AttachmentRow>('SELECT * FROM attachments WHERE id = ?', id).toArray()[0]
    if (!row || !this.readable(caller, row)) throw notFound(id)
    if (row.r2_key !== null) {
      if (!this.options.r2) {
        throw new HttpError(501, 'no_files', 'this file is in R2, and the board has no FILES binding now')
      }
      const file: StoredFile = { key: row.r2_key, name: row.name, type: row.type, size: row.size }
      return new Response(null, { headers: { [FILE_HEADER]: encodeURIComponent(JSON.stringify(file)) } })
    }
    const res = await serveFile(row, range, (r) => this.sqlStore.get(row.id, r))
    if (!res) throw notFound(id)
    return res
  }

  /**
   * POST /attachments/uploads: `{ name, type, size, sha256? }` -> `{ id, url, headers, expiresAt }`.
   * Needs post somewhere, like an upload. 413 too_large over MAX_UPLOAD_BYTES.
   */
  async startUpload(
    caller: Caller,
    input: UploadStart,
    mount: string,
  ): Promise<{ id: string; url: string; headers: Record<string, string>; expiresAt: string }> {
    const { r2, signer, prefix, maxUploadBytes } = this.options
    if (!r2 || !signer) throw noDirectUploads()
    this.canUpload(caller)
    const name = checkedName(input.name)
    if (input.size > maxUploadBytes) {
      throw new HttpError(413, 'too_large', `a direct upload here is at most ${mb(maxUploadBytes)}`)
    }
    const id = attachmentId()
    const key = `${prefix}/${id}`
    const type = mediaType(input.type)
    const now = Date.now()
    const expiresAt = now + UPLOAD_TTL_MS
    const ticket = await signer({ mount, id, key, size: input.size, type, sha256: input.sha256, expiresAt })
    this.sql.exec(
      'INSERT INTO uploads (id, uploader, name, type, size, r2_key, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      caller.principal.id,
      name,
      type,
      input.size,
      key,
      expiresAt,
      now,
    )
    this.options.changed()
    return { id, url: ticket.url, headers: ticket.headers, expiresAt: new Date(expiresAt).toISOString() }
  }

  /**
   * POST /attachments/uploads/:id. Only its uploader; anyone else, or an ID no upload has, is 404.
   * 409 not_uploaded before the bytes are in R2, 400 size_mismatch when they're another size.
   * Again after it finished: the same attachment.
   */
  async finishUpload(caller: Caller, id: string): Promise<{ attachment: AttachmentRecord }> {
    const r2 = this.options.r2
    if (!r2 || !this.options.signer) throw noDirectUploads()
    const done = this.finished(caller, id)
    if (done) return { attachment: done }
    const upload = this.pending(caller, id)
    const object = await r2.head(upload.r2_key)
    if (!object)
      throw new HttpError(409, 'not_uploaded', `upload ${id} has no bytes yet: PUT them to its URL first`)
    if (object.size !== upload.size) {
      throw new HttpError(
        400,
        'size_mismatch',
        `upload ${id} was started for ${upload.size} bytes, and ${object.size} landed`,
      )
    }
    // head() let other requests in: a second finish, or the sweep, may have been here meanwhile.
    const again = this.finished(caller, id)
    if (again) return { attachment: again }
    this.pending(caller, id)
    const record: AttachmentRecord = { id, name: upload.name, type: upload.type, size: upload.size }
    this.insert(record, caller.principal.id, upload.r2_key, 0)
    this.sql.exec('DELETE FROM uploads WHERE id = ?', id)
    return { attachment: record }
  }

  private finished(caller: Caller, id: string): AttachmentRecord | null {
    const row = this.sql
      .exec<AttachmentRow>('SELECT * FROM attachments WHERE id = ? AND uploader = ?', id, caller.principal.id)
      .toArray()[0]
    return row ? { id: row.id, name: row.name, type: row.type, size: row.size } : null
  }

  private pending(caller: Caller, id: string): UploadRow {
    const row = this.sql
      .exec<UploadRow>(
        'SELECT * FROM uploads WHERE id = ? AND uploader = ? AND expires_at > ?',
        id,
        caller.principal.id,
        Date.now() - UPLOAD_GRACE_MS,
      )
      .toArray()[0]
    if (!row) throw notFound(id)
    return row
  }

  /** When the next unfinished upload is due to go, for the alarm. */
  nextSweep(): number | null {
    const row = this.sql.exec<{ at: number | null }>('SELECT MIN(expires_at) AS at FROM uploads').one()
    return row.at === null ? null : row.at + UPLOAD_GRACE_MS
  }

  /**
   * Drops unfinished uploads past their grace, and their bytes. Rows go first, synchronously, so
   * a finish that was waiting on head() finds nothing to finish.
   */
  async sweep(now: number): Promise<void> {
    const cutoff = now - UPLOAD_GRACE_MS
    const keys = this.sql
      .exec<{ r2_key: string }>('SELECT r2_key FROM uploads WHERE expires_at <= ?', cutoff)
      .toArray()
      .map((r) => r.r2_key)
    if (keys.length === 0) return
    this.sql.exec('DELETE FROM uploads WHERE expires_at <= ?', cutoff)
    try {
      await this.options.r2?.delete(keys)
    } catch (error) {
      console.error('deleting unfinished uploads from R2 failed', keys.length, error)
    }
  }

  /**
   * Its uploader reads a file no live message carries yet (or any more). Once a message carries
   * it, the file is as readable as that message, for its uploader too: a caller narrowed since
   * (x-board-can, or a smaller can map) can't read it through the upload.
   */
  private readable(caller: Caller, row: AttachmentRow): boolean {
    return (row.uploader === caller.principal.id && !this.posted(row.id)) || this.inReadable(caller, row)
  }

  /** A message in a channel the caller reads carries the file. */
  private inReadable(caller: Caller, row: AttachmentRow): boolean {
    const readable = caller.access.sqlReadable('m.channel')
    return (
      this.sql
        .exec(
          `SELECT 1 FROM message_files f JOIN messages m ON m.id = f.message_id
           WHERE f.attachment_id = ? AND m.deleted_at IS NULL AND ${readable.sql} LIMIT 1`,
          row.id,
          ...readable.params,
        )
        .toArray().length > 0
    )
  }

  /** No live message outside `channel` carries the file. */
  private onlyIn(id: string, channel: string): boolean {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM message_files f JOIN messages m ON m.id = f.message_id
           WHERE f.attachment_id = ? AND m.deleted_at IS NULL AND m.channel <> ? LIMIT 1`,
          id,
          channel,
        )
        .toArray().length === 0
    )
  }

  /** A live message carries the file. */
  private posted(id: string): boolean {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM message_files f JOIN messages m ON m.id = f.message_id
           WHERE f.attachment_id = ? AND m.deleted_at IS NULL LIMIT 1`,
          id,
        )
        .toArray().length > 0
    )
  }

  /**
   * For a post, schedule or task into `channel`, inside its write: each ID names a stored file the
   * caller uploaded or reads now, else 400 invalid_request. Its uploader may also attach a file
   * again into a channel it can't read (a blind repost, a blind schedule's next send) when that
   * channel is the only place it was posted: it can't read the file anywhere it isn't already,
   * so it can't carry a file it lost out through a blind channel to a credential that reads
   * there. Answers them in order, without repeats. An unfinished upload is in
   * `uploads`, not here, so it names nothing yet.
   */
  claim(sql: SqlStorage, caller: Caller, ids: string[], channel: string): AttachmentRecord[] {
    const blind = !caller.access.readable(channel)
    const unique = [...new Set(ids)]
    if (unique.length > MAX_FILES) {
      throw new HttpError(400, 'invalid_request', `attachments: a message carries at most ${MAX_FILES} files`)
    }
    return unique.map((id) => {
      const row = sql.exec<AttachmentRow>('SELECT * FROM attachments WHERE id = ?', id).toArray()[0]
      const own = row?.uploader === caller.principal.id
      if (!row || !((own && blind && this.onlyIn(row.id, channel)) || this.readable(caller, row))) {
        throw new HttpError(400, 'invalid_request', `attachments: ${id} isn't a file this board stored`)
      }
      return { id: row.id, name: row.name, type: row.type, size: row.size }
    })
  }
}

export const noDirectUploads = () =>
  new HttpError(
    501,
    'no_direct_uploads',
    'this board signs no upload URLs: files go to POST /attachments, 4 MB at most',
  )

/** The body, up to `max` bytes, else the error `tooLarge` makes. */
async function readCapped(request: Request, max: number, tooLarge: () => HttpError): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => {})
      throw tooLarge()
    }
    parts.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}
