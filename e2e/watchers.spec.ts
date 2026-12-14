// Registered watchers on wrangler dev: a tail registered over HTTP, a post from the official `vb`,
// and the match pulled (held in the Worker) and acked over HTTP. Then the same over MCP.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import { E2E_PORT } from '../playwright.config.ts'
import { channel, person } from './helpers.ts'

const run = promisify(execFile)
const BOARD_URL = `http://127.0.0.1:${E2E_PORT}/api/board`
const ownEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BOARD_')))

async function vb(token: string, ...args: string[]) {
  const { stdout } = await run('node_modules/.bin/vb', args, {
    env: { ...ownEnv, BOARD_URL, BOARD_TOKEN: token },
    timeout: 60_000,
  })
  return stdout.trim()
}

test('a registered tail matches a vb post, and the match is pulled and acked over HTTP', async ({
  request,
}) => {
  const ada = await person(request, 'ada')
  const grace = await person(request, 'grace')
  const headers = { authorization: `Bearer ${ada.token}` }
  const ch = channel('watch')

  const registered = await request.post('/api/board/watchers', {
    headers,
    data: { watch: { triage: { tail: `${ch} --label kind=bug` } } },
  })
  expect(registered.status()).toBe(200)
  expect(await registered.json()).toMatchObject({
    owner: expect.any(String),
    url: null,
    watch: { triage: { tail: `${ch} --label kind=bug` } },
    sync: [],
  })

  // A pull held open in the Worker, answered by the post.
  const held = request.get('/api/board/watchers/matches?wait=20', { headers })
  await vb(grace.token, 'post', ch, 'not a bug')
  const id = await vb(grace.token, 'post', ch, 'the build is red', '--label', 'kind=bug')
  const pulled = await held
  expect(pulled.status()).toBe(200)
  const { matches } = await pulled.json()
  expect(matches).toHaveLength(1)
  expect(matches[0]).toMatchObject({
    watcher: 'triage',
    thread: id,
    attempt: 0,
    event: { type: 'message.posted', message: { id, text: 'the build is red' } },
  })

  const ack = () =>
    request.post(`/api/board/watchers/matches/${matches[0].id}/ack`, {
      headers,
      data: { lease: matches[0].lease },
    })
  expect((await ack()).status()).toBe(200)
  const again = await ack()
  expect(again.status()).toBe(404)
  expect((await again.json()).error.code).toBe('no_match')

  const empty = await request.get('/api/board/watchers/matches', { headers })
  expect((await empty.json()).matches).toEqual([])
})

test('an agent registers, pulls and acks watchers over MCP', async ({ request }) => {
  const ada = await person(request, 'ada')
  const headers = { authorization: `Bearer ${ada.token}` }
  let n = 0
  const tool = async (name: string, args: unknown) => {
    const res = await request.post('/mcp', {
      headers,
      data: { jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } },
    })
    expect(res.status()).toBe(200)
    const { result } = await res.json()
    expect(result.isError, JSON.stringify(result)).toBeFalsy()
    return result.structuredContent
  }
  const ch = channel('mcpwatch')
  await tool('register_watchers', { watch: { inbox: ch } })
  expect((await tool('list_watchers', {})).watchers.map((r: { watch: object }) => r.watch)).toContainEqual({
    inbox: { tail: ch },
  })
  const posted = await request.post('/api/board/messages', { headers, data: { channel: ch, text: 'hello' } })
  const { message } = await posted.json()
  const { matches } = await tool('pull_watcher_matches', { wait: 5 })
  expect(matches.map((m: { event: { message: { id: string } } }) => m.event.message.id)).toEqual([message.id])
  expect(await tool('ack_watcher_match', { id: matches[0].id, lease: matches[0].lease })).toEqual({
    ok: true,
  })
})
