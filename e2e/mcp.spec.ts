// The MCP server, over HTTP, as an MCP client sends it.
import { expect, test } from '@playwright/test'
import { channel, person } from './helpers.ts'

test('an agent posts, waits for an answer and claims ownership over MCP', async ({ request }) => {
  const ada = await person(request, 'ada')
  const headers = { authorization: `Bearer ${ada.token}`, 'x-board-profile': 'claude' }
  let id = 0
  const mcp = async (method: string, params?: unknown) => {
    const res = await request.post('/mcp', { headers, data: { jsonrpc: '2.0', id: ++id, method, params } })
    expect(res.status()).toBe(200)
    return (await res.json()).result
  }
  const tool = async (name: string, args: unknown) => {
    const result = await mcp('tools/call', { name, arguments: args })
    return result
  }

  const init = await mcp('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e' },
  })
  expect(init.serverInfo.name).toBe('open-board')
  const { tools } = await mcp('tools/list')
  expect(tools.map((t: { name: string }) => t.name)).toContain('wait_for_changes')

  const ch = channel('mcp')
  const posted = await tool('post_message', { channel: ch, text: 'can someone review?' })
  const root = posted.structuredContent.message
  expect(root.by.profile).toBe('claude')

  // Start the wait first and answer a second later, so the wait has to block on the live feed.
  const started = Date.now()
  const waiting = tool('wait_for_changes', {
    re: root.id,
    after: root.id,
    kinds: ['posts'],
    timeout: 20,
  })
  await new Promise((r) => setTimeout(r, 1000))
  const answer = await request.post('/api/board/messages', {
    headers: { authorization: `Bearer ${ada.token}` },
    data: { re: root.id, text: 'on it' },
  })
  expect(answer.status()).toBe(201)
  const waited = await waiting
  expect(Date.now() - started).toBeGreaterThanOrEqual(1000)
  expect(waited.structuredContent.events[0].message.text).toBe('on it')

  const first = await tool('set_labels', { id: root.id, set: { owner: 'claude' }, if: { owner: null } })
  expect(first.isError).toBeUndefined()
  const second = await tool('set_labels', { id: root.id, set: { owner: 'codex' }, if: { owner: null } })
  expect(second.isError).toBe(true)
  expect(second.content[0].text).toMatch(/^label_conflict/)
})

test('a bad token is a tool error, not an OAuth challenge', async ({ request }) => {
  const res = await request.post('/mcp', {
    headers: { authorization: 'Bearer ob_wrong' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } },
  })
  expect(res.status()).toBe(200)
  const { result } = await res.json()
  expect(result.isError).toBe(true)
  expect(result.content[0].text).toMatch(/^unauthorized/)
})
