import { randomBytes } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { E2E_ADMIN_SECRET } from '../playwright.config.ts'

export interface Person {
  handle: string
  token: string
}

/** A fresh person with an `all` token, through the admin API. */
export async function person(request: APIRequestContext, prefix = 'p'): Promise<Person> {
  const handle = `${prefix}${randomBytes(4).toString('hex')}`
  const res = await request.post('/api/admin/people', {
    headers: { authorization: `Bearer ${E2E_ADMIN_SECRET}` },
    data: { handle, kind: 'person' },
  })
  if (!res.ok()) throw new Error(`minting ${handle} failed: ${res.status()} ${await res.text()}`)
  const { token } = (await res.json()) as { token: string }
  return { handle, token }
}

export function channel(prefix = 'e2e'): string {
  return `${prefix}-${randomBytes(3).toString('hex')}`
}
