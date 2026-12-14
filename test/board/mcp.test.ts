import { describe, expect, it } from 'vitest'
import { client, fetchWorker, ORIGIN, person, unique } from './helpers'

/** One MCP tool call through the Worker, as `token`. */
async function tool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetchWorker(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  expect(res.status).toBe(200)
  return (
    (await res.json()) as {
      // biome-ignore lint/suspicious/noExplicitAny: each tool answers its own route's JSON
      result: { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, any> }
    }
  ).result
}

describe('MCP task tools, through the Worker', () => {
  it('files a held task and lifts, cancels and reopens with the HTTP permission checks', async () => {
    const owner = await person()
    // Not manage: only a task's owner, or manage in its channel, changes it.
    const other = await person(undefined, { can: { '*': ['read', 'post', 'label'] } })
    const channel = unique('mcp')
    const made = await tool(owner.token, 'create_task', {
      channel,
      text: 'which one?',
      hold: { kind: 'decision', reason: 'which one?' },
    })
    expect(made.isError).toBeUndefined()
    const id = made.structuredContent.task.id
    expect(made.structuredContent.task.task.state).toBe('blocked')

    // Someone else's task: the route's own 403 comes back as a tool error.
    const refused = await tool(other.token, 'unblock_task', { id })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toMatch(/^task_not_owned: /)

    expect((await tool(owner.token, 'unblock_task', { id })).structuredContent.task.task.state).toBe('ready')
    const first = (await tool(owner.token, 'create_task', { channel, text: 'first' })).structuredContent.task
    await tool(owner.token, 'set_task_needs', { id, needs: [first.id] })
    expect((await client(owner.token).get(`/messages/${id}`)).message.task).toMatchObject({
      state: 'waiting',
      needs: [first.id],
    })
    await tool(owner.token, 'set_task_needs', { id, needs: [] })
    // A task is kept for one of its owner's profiles.
    const fx = `${owner.principal.id}+fx`
    expect((await tool(owner.token, 'assign_task', { id, for: fx })).structuredContent.task.task.for).toBe(fx)
    expect((await tool(owner.token, 'assign_task', { id, for: null })).structuredContent.task.task.for).toBe(
      null,
    )
    expect(
      (await tool(owner.token, 'cancel_task', { id, reason: 'not needed' })).structuredContent.task.task
        .state,
    ).toBe('canceled')

    const claimed = (await tool(owner.token, 'claim_task', { id: first.id })).structuredContent.claim
    await tool(owner.token, 'fail_task', {
      id: first.id,
      epoch: claimed.epoch,
      token: claimed.token,
      reason: 'flaky',
    })
    expect((await tool(owner.token, 'reopen_task', { id: first.id })).structuredContent.task.task.state).toBe(
      'ready',
    )
  })
})
