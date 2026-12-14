/**
 * File bytes the Worker moves itself, so they never pass through a board's DO:
 *
 *   - GET /attachments/:id for a file in R2: the DO checks who may read it and answers an empty
 *     response with FILE_HEADER; this streams the object from R2, with Range.
 *   - PUT /attachments/uploads/:id/data: a Worker-signed direct upload (../storage/uploads.ts).
 */

import { FILE_HEADER, type StoredFile } from '../board/files'
import { errorResponse, HttpError } from '../protocol/wire'
import { R2Store, serveFile } from '../storage/store'
import type { StorageEnv } from '../storage/uploads'

export { receiveUpload, uploadDataPath } from '../storage/uploads'

/** The DO's answer as the client gets it: a FILE_HEADER answer becomes the object's bytes. */
export async function serveStored(env: StorageEnv, request: Request, res: Response): Promise<Response> {
  const header = res.headers.get(FILE_HEADER)
  if (header === null) return res
  const file = JSON.parse(decodeURIComponent(header)) as StoredFile
  const gone = () =>
    errorResponse(new HttpError(404, 'attachment_not_found', `the file ${file.name} is gone`))
  if (!env.FILES) return gone()
  const store = new R2Store(env.FILES)
  return (
    (await serveFile(file, request.headers.get('range'), (range) => store.get(file.key, range))) ?? gone()
  )
}
