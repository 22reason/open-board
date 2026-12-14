import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { admin, fetchWorker, ORIGIN, unique } from '../board/helpers'

const FILES = (env as unknown as { FILES: R2Bucket }).FILES

it("deleting a board deletes its R2 files and no other board's", async () => {
  const name = unique('del').toLowerCase()
  expect((await admin('/boards', { name })).status).toBe(201)
  const mine = `attachments/${env.BOARD.idFromName(`board:${name}`).toString()}`
  const other = `attachments/${env.BOARD.idFromName('board:general').toString()}`
  await FILES.put(`${mine}/a`, 'a')
  await FILES.put(`${mine}/b`, 'b')
  await FILES.put(`${other}/keep-${name}`, 'k')

  const res = await fetchWorker(`${ORIGIN}/api/admin/boards/${name}?confirm=${name}`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer test-admin' },
  })
  expect(await res.json()).toEqual({ board: name, deleted: true, files: 2 })
  expect((await FILES.list({ prefix: `${mine}/` })).objects).toEqual([])
  expect(await FILES.head(`${other}/keep-${name}`)).not.toBeNull()
})
