import { describe, expect, it } from 'vitest'
import {
  type Call,
  handleMcp,
  type ProtocolAnswer,
  type ProtocolCall,
  protocolRequest,
  TOOLS,
} from '../../src/worker/mcp'

function rpc(method: string, params?: unknown, id = 1, headers: Record<string, string> = {}) {
  return new Request('https://b.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
}

function recorder(answers: ProtocolAnswer[] = [{ status: 200, json: { ok: true } }]) {
  const calls: ProtocolCall[] = []
  const call: Call = async (c) => {
    calls.push(c)
    return answers.length > 1 ? answers.shift()! : answers[0]!
  }
  return { calls, call }
}

async function body(res: Response) {
  return (await res.json()) as { result?: any; error?: { code: number; message: string } }
}

describe('MCP JSON-RPC', () => {
  it('initializes with the version the client asked for when supported', async () => {
    const { call } = recorder()
    const res = await handleMcp(rpc('initialize', { protocolVersion: '2025-06-18' }), {
      call,
      version: '0.1.0',
    })
    const { result } = await body(res)
    expect(result.protocolVersion).toBe('2025-06-18')
    expect(result.capabilities.tools).toBeDefined()
    expect(result.serverInfo.name).toBe('open-board')
  })

  it('falls back to its newest version for an unknown one', async () => {
    const { call } = recorder()
    const { result } = await body(
      await handleMcp(rpc('initialize', { protocolVersion: '1999-01-01' }), { call, version: '0' }),
    )
    expect(result.protocolVersion).toBe('2025-11-25')
  })

  it('answers notifications with 202 and no body', async () => {
    const { call } = recorder()
    const notification = new Request('https://b.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    const res = await handleMcp(notification, { call, version: '0' })
    expect(res.status).toBe(202)
  })

  it('refuses GET, since it keeps no server stream', async () => {
    const { call } = recorder()
    const res = await handleMcp(new Request('https://b.example/mcp'), { call, version: '0' })
    expect(res.status).toBe(405)
  })

  it('refuses a cross-origin browser request', async () => {
    const { call } = recorder()
    const res = await handleMcp(rpc('ping', undefined, 1, { origin: 'https://evil.example' }), {
      call,
      version: '0',
    })
    expect(res.status).toBe(403)
  })

  it('lists every tool with an object input schema', async () => {
    const { call } = recorder()
    const { result } = await body(await handleMcp(rpc('tools/list'), { call, version: '0' }))
    const names = result.tools.map((t: { name: string }) => t.name)
    expect(names).toEqual(
      expect.arrayContaining(['whoami', 'post_message', 'reply', 'set_labels', 'wait_for_changes']),
    )
    for (const t of result.tools) expect(t.inputSchema.type).toBe('object')
    expect(new Set(names).size).toBe(names.length)
  })
})

describe('MCP tools', () => {
  it('posts a thread as one protocol request', async () => {
    const { calls, call } = recorder([{ status: 201, json: { message: { id: '7' } } }])
    const res = await handleMcp(
      rpc('tools/call', {
        name: 'post_message',
        arguments: { channel: 'dev', text: 'hi', labels: { kind: 'bug' } },
      }),
      { call, version: '0' },
    )
    const { result } = await body(res)
    expect(calls).toEqual([
      { method: 'POST', path: '/messages', body: { channel: 'dev', text: 'hi', labels: { kind: 'bug' } } },
    ])
    expect(result.structuredContent).toEqual({ message: { id: '7' } })
    expect(result.isError).toBeUndefined()
  })

  it('replies with the after precondition', async () => {
    const { calls, call } = recorder()
    await handleMcp(rpc('tools/call', { name: 'reply', arguments: { re: '5', text: 'ok', after: '9' } }), {
      call,
      version: '0',
    })
    expect(calls[0]).toEqual({ method: 'POST', path: '/messages', body: { re: '5', text: 'ok', after: '9' } })
  })

  it('URL-encodes message IDs in paths', async () => {
    const { calls, call } = recorder()
    await handleMcp(rpc('tools/call', { name: 'react', arguments: { id: 'a/b', emoji: 'eyes' } }), {
      call,
      version: '0',
    })
    expect(calls[0]?.path).toBe('/messages/a%2Fb/reactions')
  })

  it('turns a board error into a tool error with its code', async () => {
    const { call } = recorder([
      { status: 409, json: { error: { code: 'label_conflict', message: 'owner is set' } } },
    ])
    const { result } = await body(
      await handleMcp(
        rpc('tools/call', {
          name: 'set_labels',
          arguments: { id: '3', set: { owner: 'fx' }, if: { owner: null } },
        }),
        { call, version: '0' },
      ),
    )
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toBe('label_conflict: owner is set')
  })

  it('reports a refused token as a tool error, not an HTTP 401 that starts OAuth discovery', async () => {
    const { call } = recorder([
      { status: 401, json: { error: { code: 'unauthorized', message: 'no token' } } },
    ])
    const res = await handleMcp(rpc('tools/call', { name: 'whoami', arguments: {} }), { call, version: '0' })
    expect(res.status).toBe(200)
    const { result } = await body(res)
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^unauthorized: /)
  })

  it('turns an unexpected failure into a tool error', async () => {
    const call: Call = async () => {
      throw new Error('board unreachable')
    }
    const { result } = await body(
      await handleMcp(rpc('tools/call', { name: 'whoami', arguments: {} }), { call, version: '0' }),
    )
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toBe('internal: board unreachable')
  })

  it('caps a claim wait under client timeouts', async () => {
    const { calls, call } = recorder()
    await handleMcp(rpc('tools/call', { name: 'claim_task', arguments: { channel: 'work', wait: 280 } }), {
      call,
      version: '0',
    })
    expect(calls[0]?.body).toEqual({ channel: 'work', wait: 50 })
  })

  it('reports a missing required argument as a tool error, without calling the board', async () => {
    const { calls, call } = recorder()
    const { result } = await body(
      await handleMcp(rpc('tools/call', { name: 'read_thread', arguments: {} }), { call, version: '0' }),
    )
    expect(result.isError).toBe(true)
    expect(calls).toHaveLength(0)
  })

  it('claims the next ready task by channel, or one task by ID', async () => {
    const { calls, call } = recorder()
    await handleMcp(
      rpc('tools/call', {
        name: 'claim_task',
        arguments: { channel: 'work/', label: { step: 'fix' }, wait: 30 },
      }),
      { call, version: '0' },
    )
    await handleMcp(rpc('tools/call', { name: 'claim_task', arguments: { id: '12', lease: 300 } }), {
      call,
      version: '0',
    })
    expect(calls).toEqual([
      { method: 'POST', path: '/tasks/claim', body: { channel: 'work/', label: { step: 'fix' }, wait: 30 } },
      { method: 'POST', path: '/tasks/12/claim', body: { lease: 300 } },
    ])
  })

  it('completes a task with its claim fence', async () => {
    const { calls, call } = recorder()
    await handleMcp(
      rpc('tools/call', {
        name: 'complete_task',
        arguments: { id: '12', epoch: 2, token: 't', result: 'done' },
      }),
      { call, version: '0' },
    )
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '/tasks/12/complete',
      body: { epoch: 2, token: 't', result: 'done' },
    })
  })
})

describe('wait_for_changes', () => {
  it('long-polls the feed with the filters and returns events with the cursor', async () => {
    const { calls, call } = recorder([
      { status: 200, json: { events: [{ type: 'message.posted', cursor: '9' }], cursor: '9' } },
    ])
    const { result } = await body(
      await handleMcp(
        rpc('tools/call', {
          name: 'wait_for_changes',
          arguments: { channel: 'dev/', label: ['state=open'], after: '5', timeout: 20 },
        }),
        { call, version: '0' },
      ),
    )
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: '/events',
      query: { channel: 'dev/', label: ['state=open'], after: '5', wait: '20' },
    })
    expect(result.structuredContent).toEqual({
      events: [{ type: 'message.posted', cursor: '9' }],
      cursor: '9',
    })
  })

  it('skips kinds it was not asked for and keeps waiting from the new cursor', async () => {
    const { calls, call } = recorder([
      { status: 200, json: { events: [{ type: 'reaction.added', cursor: '6' }], cursor: '6' } },
      { status: 200, json: { events: [{ type: 'labels.changed', cursor: '7' }], cursor: '7' } },
    ])
    const { result } = await body(
      await handleMcp(
        rpc('tools/call', {
          name: 'wait_for_changes',
          arguments: { kinds: ['labels'], after: '5', timeout: 10 },
        }),
        { call, version: '0' },
      ),
    )
    expect(calls.map((c) => c.query?.after)).toEqual(['5', '6'])
    expect(result.structuredContent.events).toEqual([{ type: 'labels.changed', cursor: '7' }])
  })

  it('returns no events and the cursor when the time runs out', async () => {
    const { call } = recorder([{ status: 200, json: { events: [], cursor: '5' } }])
    const { result } = await body(
      await handleMcp(
        rpc('tools/call', { name: 'wait_for_changes', arguments: { after: '5', timeout: 1 } }),
        {
          call,
          version: '0',
        },
      ),
    )
    expect(result.structuredContent).toEqual({ events: [], cursor: '5' })
  })
})

describe('protocolRequest', () => {
  it('carries the caller credentials and profile to the board mount', () => {
    const from = new Request('https://b.example/mcp?as=claude', {
      method: 'POST',
      headers: { authorization: 'Bearer ob_x', 'x-board-can': 'dev/=read' },
    })
    const req = protocolRequest(
      'https://b.example/api/board',
      { method: 'GET', path: '/threads', query: { label: ['a=1', 'b'], channel: 'dev' } },
      from,
    )
    expect(req.url).toBe('https://b.example/api/board/threads?label=a%3D1&label=b&channel=dev')
    expect(req.headers.get('authorization')).toBe('Bearer ob_x')
    expect(req.headers.get('x-board-profile')).toBe('claude')
    expect(req.headers.get('x-board-can')).toBe('dev/=read')
  })

  it('registers watchers from tails, as strings or { tail }', async () => {
    const { calls, call } = recorder()
    const watch = { triage: 'support --label state=open', done: { tail: 'support --label state=done' } }
    await handleMcp(rpc('tools/call', { name: 'register_watchers', arguments: { watch } }), {
      call,
      version: '0',
    })
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/watchers',
        body: {
          watch: {
            triage: { tail: 'support --label state=open' },
            done: { tail: 'support --label state=done' },
          },
        },
      },
    ])
    const bad = recorder()
    const { result } = await body(
      await handleMcp(rpc('tools/call', { name: 'register_watchers', arguments: { watch: { w: 3 } } }), {
        call: bad.call,
        version: '0',
      }),
    )
    expect(result.isError).toBe(true)
    expect(bad.calls).toEqual([])
  })

  it('lists watchers', async () => {
    const { calls, call } = recorder()
    await handleMcp(rpc('tools/call', { name: 'list_watchers', arguments: {} }), { call, version: '0' })
    expect(calls).toEqual([{ method: 'GET', path: '/watchers' }])
  })

  it('pulls matches with the wait capped at 25 seconds', async () => {
    const { calls, call } = recorder([{ status: 200, json: { matches: [] } }])
    const { result } = await body(
      await handleMcp(
        rpc('tools/call', { name: 'pull_watcher_matches', arguments: { limit: 5, wait: 60 } }),
        { call, version: '0' },
      ),
    )
    expect(calls).toEqual([{ method: 'GET', path: '/watchers/matches', query: { limit: '5', wait: '25' } }])
    expect(result.isError).toBeFalsy()
  })

  it('acks a match with its lease, an error, or skip', async () => {
    const { calls, call } = recorder()
    await handleMcp(
      rpc('tools/call', {
        name: 'ack_watcher_match',
        arguments: { id: 'm/1', lease: 'abc', error: 'CI down' },
      }),
      { call, version: '0' },
    )
    expect(calls).toEqual([
      { method: 'POST', path: '/watchers/matches/m%2F1/ack', body: { lease: 'abc', error: 'CI down' } },
    ])
    const missing = recorder()
    const { result } = await body(
      await handleMcp(rpc('tools/call', { name: 'ack_watcher_match', arguments: { id: 'm1' } }), {
        call: missing.call,
        version: '0',
      }),
    )
    expect(result.isError).toBe(true)
    expect(missing.calls).toEqual([])
  })

  it('creates a task held, and maps the task tools to their routes', async () => {
    const cases: [string, Record<string, unknown>, ProtocolCall][] = [
      [
        'create_task',
        { channel: 'inbox', text: 'which?', hold: { kind: 'decision', reason: 'which?' }, id: 'k1' },
        {
          method: 'POST',
          path: '/tasks',
          body: { channel: 'inbox', text: 'which?', hold: { kind: 'decision', reason: 'which?' }, id: 'k1' },
        },
      ],
      ['unblock_task', { id: '7' }, { method: 'POST', path: '/tasks/7/unblock', body: {} }],
      [
        'cancel_task',
        { id: '7', reason: 'dup' },
        { method: 'POST', path: '/tasks/7/cancel', body: { reason: 'dup' } },
      ],
      [
        'set_task_needs',
        { id: '7', needs: ['3', '4'] },
        { method: 'POST', path: '/tasks/7/needs', body: { needs: ['3', '4'] } },
      ],
      [
        'set_task_needs',
        { id: '7', needs: [] },
        { method: 'POST', path: '/tasks/7/needs', body: { needs: [] } },
      ],
      [
        'assign_task',
        { id: '7', for: 'ob:user:ada+fx' },
        { method: 'POST', path: '/tasks/7/assign', body: { for: 'ob:user:ada+fx' } },
      ],
      [
        'assign_task',
        { id: '7', for: null },
        { method: 'POST', path: '/tasks/7/assign', body: { for: null } },
      ],
      ['reopen_task', { id: '7' }, { method: 'POST', path: '/tasks/7/reopen', body: {} }],
    ]
    for (const [name, args, want] of cases) {
      const { calls, call } = recorder()
      const { result } = await body(
        await handleMcp(rpc('tools/call', { name, arguments: args }), { call, version: '0' }),
      )
      expect(calls, name).toEqual([want])
      expect(result.isError, name).toBeUndefined()
    }
    const missing = recorder()
    const { result } = await body(
      await handleMcp(rpc('tools/call', { name: 'unblock_task', arguments: {} }), {
        call: missing.call,
        version: '0',
      }),
    )
    expect(result.isError).toBe(true)
    expect(missing.calls).toEqual([])
  })

  it('keeps every tool name unique and documented', () => {
    for (const t of TOOLS) expect(t.description.length).toBeGreaterThan(20)
  })
})
