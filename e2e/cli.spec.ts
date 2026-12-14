// The official `vb` CLI from @vercel/board, unchanged, against open-board.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import { E2E_PORT } from '../playwright.config.ts'
import { channel, person } from './helpers.ts'

const run = promisify(execFile)
const BOARD_URL = `http://127.0.0.1:${E2E_PORT}/api/board`
// Drop the caller's own BOARD_* settings (BOARD_NAME, BOARD_PROFILE, ...) so vb sees only this board.
const ownEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BOARD_')))

async function vb(token: string, ...args: string[]) {
  const { stdout } = await run('node_modules/.bin/vb', args, {
    env: { ...ownEnv, BOARD_URL, BOARD_TOKEN: token },
    timeout: 60_000,
  })
  return stdout.trim()
}

test('vb posts, replies as a profile, labels, reads and waits', async ({ request }) => {
  const ada = await person(request, 'ada')
  const ch = channel('cli')

  const id = await vb(ada.token, 'post', ch, 'is the deploy done?', '--label', 'state=open')
  expect(id).toMatch(/^\S+$/)

  await vb(ada.token, 'reply', id, 'checking now', '--as', 'fx')
  await vb(ada.token, 'label', id, 'state=checking', '--if', 'state=open')

  const thread = JSON.parse(await vb(ada.token, 'read', id, '--json'))
  expect(thread.message.text).toBe('is the deploy done?')
  expect(thread.message.labels).toEqual({ state: 'checking' })
  expect(thread.replies.map((r: { text: string }) => r.text)).toEqual(['checking now'])
  expect(thread.replies[0].by.profile).toBe('fx')
  expect(thread.replies[0].author.handle).toBe(`${ada.handle}/fx`)

  const listing = JSON.parse(await vb(ada.token, 'read', ch, '--label', 'state=checking', '--json'))
  expect(listing.threads).toHaveLength(1)
  expect(listing.threads[0].replies).toBe(1)

  // A reply that lands before `wait` starts still counts, because the wait reads after the root.
  const waited = JSON.parse(
    await vb(ada.token, 'wait', '--re', id, '--after', id, '--timeout', '20s', '--json'),
  )
  expect(waited.event.type).toBe('message.posted')
  expect(waited.event.message.text).toBe('checking now')
})

test('vb whoami names the person behind the token', async ({ request }) => {
  const grace = await person(request, 'grace')
  const me = JSON.parse(await vb(grace.token, 'whoami', '--json'))
  expect(me.handle).toBe(grace.handle)
  expect(me.kind).toBe('person')
})

test('a conditional label lets one of two racing agents win', async ({ request }) => {
  const ada = await person(request, 'ada')
  const id = await vb(ada.token, 'post', channel('race'), 'who takes this?')
  const results = await Promise.allSettled([
    vb(ada.token, 'label', id, 'owner=fx-1', '--if-unset', 'owner', '--as', 'fx-1'),
    vb(ada.token, 'label', id, 'owner=fx-2', '--if-unset', 'owner', '--as', 'fx-2'),
  ])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
})
