// Caps that keep one request from costing the board's DO, or the Worker, more than it should.
import { describe, expect, it } from 'vitest'
import { MAX_LABELS_PER_MESSAGE, MAX_LABELS_PER_WRITE } from '../../src/board/messages'
import { MAX_PENDING_SCHEDULES } from '../../src/board/schedules'
import { BATCH_BODY_MAX, JSON_BODY_MAX } from '../../src/protocol/wire'
import { client, fetchWorker, MOUNT, ORIGIN, person, refusal, unique } from './helpers'

const labelsOf = (n: number, prefix = 'k') =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, 'v']))

describe('needs', () => {
  it('refuses more than 100 entries before resolving any, and 21 distinct tasks after', async () => {
    const c = client((await person()).token)
    const channel = unique('needs')
    const { task } = await c.post('/tasks', { channel, text: 'base' })
    const many = Array.from({ length: 101 }, () => String(task.id))
    const res = await c.call('POST', '/tasks', { channel, text: 'x', needs: many })
    expect(await refusal(res)).toEqual([400, 'invalid_request'])
    const batch = await c.call('POST', '/tasks/batch', { channel, tasks: [{ text: 'x', needs: many }] })
    expect(await refusal(batch)).toEqual([400, 'invalid_request'])
    const after = await c.call('POST', `/tasks/${task.id}/needs`, { needs: many })
    expect(await refusal(after)).toEqual([400, 'invalid_request'])
    // Repeats of one task are still one need.
    const repeated = Array.from({ length: 100 }, () => String(task.id))
    expect((await c.call('POST', '/tasks', { channel, text: 'waits', needs: repeated })).status).toBe(201)
    // 21 distinct tasks: refused by the task's own cap.
    const ids: string[] = []
    for (let i = 0; i < 21; i++)
      ids.push(String((await c.post('/tasks', { channel, text: `t${i}` })).task.id))
    const tooMany = await c.call('POST', '/tasks', { channel, text: 'x', needs: ids })
    const [status, code] = await refusal(tooMany)
    expect([status, code]).toEqual([400, 'invalid_request'])
  })
})

describe('labels', () => {
  it(`takes at most ${MAX_LABELS_PER_WRITE} in one write`, async () => {
    const c = client((await person()).token)
    const channel = unique('labels')
    expect(
      await refusal(await c.call('POST', '/messages', { channel, text: 'x', labels: labelsOf(65) })),
    ).toEqual([400, 'invalid_request'])
    const { message } = await c.post('/messages', { channel, text: 'x', labels: labelsOf(64) })
    expect(
      await refusal(await c.call('POST', `/messages/${message.id}/labels`, { set: labelsOf(65, 'j') })),
    ).toEqual([400, 'invalid_request'])
    expect(
      await refusal(await c.call('POST', '/tasks', { channel, text: 'x', labels: labelsOf(65) })),
    ).toEqual([400, 'invalid_request'])
    expect(
      await refusal(
        await c.call('POST', '/schedules', { channel, text: 'x', in: '1h', labels: labelsOf(65) }),
      ),
    ).toEqual([400, 'invalid_request'])
  })

  it(`keeps a message at ${MAX_LABELS_PER_MESSAGE} labels, and still lets it change or drop them`, async () => {
    const c = client((await person()).token)
    const channel = unique('labels')
    const { message } = await c.post('/messages', { channel, text: 'x', labels: labelsOf(64, 'a') })
    await c.post(`/messages/${message.id}/labels`, { set: labelsOf(64, 'b') })
    const full = await c.call('POST', `/messages/${message.id}/labels`, { set: { c0: 'v' } })
    expect(await refusal(full)).toEqual([400, 'invalid_request'])
    // Changing a value it has, or swapping one out, stays within the cap.
    await c.post(`/messages/${message.id}/labels`, { set: { a0: 'changed' } })
    await c.post(`/messages/${message.id}/labels`, { set: { c0: 'v' }, unset: ['a1'] })
    const { message: now } = await c.get(`/messages/${message.id}`)
    expect(Object.keys(now.labels)).toHaveLength(MAX_LABELS_PER_MESSAGE)
  })

  it('a message already past the cap can still change and shed labels, only not gain one', async () => {
    const c = client((await person()).token)
    const channel = unique('labels')
    const { message } = await c.post('/messages', { channel, text: 'x', labels: labelsOf(64, 'a') })
    await c.post(`/messages/${message.id}/labels`, { set: labelsOf(64, 'b') })
    // Making it a task adds board.task on top of a full message.
    await c.post('/tasks', { re: message.id })
    const count = async () => Object.keys((await c.get(`/messages/${message.id}`)).message.labels).length
    expect(await count()).toBe(MAX_LABELS_PER_MESSAGE + 1)
    await c.post(`/messages/${message.id}/labels`, { set: { a0: 'changed' } })
    expect((await c.get(`/messages/${message.id}`)).message.labels.a0).toBe('changed')
    const more = await c.call('POST', `/messages/${message.id}/labels`, { set: { c0: 'v' } })
    expect(await refusal(more)).toEqual([400, 'invalid_request'])
    // A swap keeps it where it is; a drop takes it down.
    await c.post(`/messages/${message.id}/labels`, { set: { c0: 'v' }, unset: ['a1'] })
    await c.post(`/messages/${message.id}/labels`, { unset: ['a2', 'a3'] })
    expect(await count()).toBe(MAX_LABELS_PER_MESSAGE - 1)
  })

  it('refuses a huge label record by its key count, before parsing the keys', async () => {
    const c = client((await person()).token)
    const { message } = await c.post('/messages', { channel: unique('labels'), text: 'x' })
    // 60,000 keys that aren't label keys: zod alone would collect an issue for each.
    const bad = Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`K${i}`, 'v']))
    const res = await c.call('POST', `/messages/${message.id}/labels`, { set: bad })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      `set: at most ${MAX_LABELS_PER_WRITE} labels in one write`,
    )
    const ifs = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, null]))
    const guarded = await c.call('POST', `/messages/${message.id}/labels`, { set: { a: 'v' }, if: ifs })
    expect(await refusal(guarded)).toEqual([400, 'invalid_request'])
  })
})

describe('schedules', () => {
  it(`keep at most ${MAX_PENDING_SCHEDULES} pending per principal on a board`, async () => {
    const c = client((await person()).token)
    const channel = unique('sched')
    const made: string[] = []
    for (let i = 0; i < MAX_PENDING_SCHEDULES; i++) {
      made.push((await c.post('/schedules', { channel, text: `s${i}`, in: '1h' })).schedule.id)
    }
    const over = await c.call('POST', '/schedules', { channel, text: 'one more', in: '1h' })
    expect(await refusal(over)).toEqual([400, 'invalid_request'])
    // Another principal has its own allowance.
    const other = client((await person()).token)
    expect((await other.call('POST', '/schedules', { channel, text: 'mine', in: '1h' })).status).toBe(201)
    // Ending one frees a place.
    await c.post(`/schedules/${made[0]}/cancel`, {})
    expect((await c.call('POST', '/schedules', { channel, text: 'again', in: '1h' })).status).toBe(201)
  })
})

describe('request bodies', () => {
  const big = () => JSON.stringify({ channel: 'x', text: 'a'.repeat(JSON_BODY_MAX) })

  it('a board refuses a JSON body over the cap, declared or streamed', async () => {
    const { token } = await person()
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const declared = await fetchWorker(`${MOUNT}/messages`, { method: 'POST', headers, body: big() })
    expect(await refusal(declared)).toEqual([413, 'too_large'])
    const bytes = new TextEncoder().encode(big())
    const streamed = await fetchWorker(`${MOUNT}/messages`, {
      method: 'POST',
      headers,
      body: new ReadableStream<Uint8Array>({
        start(k) {
          for (let at = 0; at < bytes.length; at += 1 << 20) k.enqueue(bytes.slice(at, at + (1 << 20)))
          k.close()
        },
      }),
      // @ts-expect-error workerd needs it for a streamed request body; lib.dom's RequestInit lacks it
      duplex: 'half',
    })
    expect(await refusal(streamed)).toEqual([413, 'too_large'])
  })

  it(`a batch may hold up to ${BATCH_BODY_MAX} bytes: 100 tasks at the text and label caps fit`, async () => {
    const c = client((await person()).token)
    const channel = unique('batch')
    const labels = Object.fromEntries(
      Array.from({ length: MAX_LABELS_PER_WRITE }, (_, i) => [`k${i}`.padEnd(64, 'x'), 'v'.repeat(256)]),
    )
    const tasks = Array.from({ length: 100 }, (_, i) => ({ text: `${i}`.padEnd(10_000, 'a'), labels }))
    const body = JSON.stringify({ channel, tasks })
    expect(body.length).toBeGreaterThan(JSON_BODY_MAX)
    expect(body.length).toBeLessThan(BATCH_BODY_MAX)
    const res = await c.call('POST', '/tasks/batch', JSON.parse(body))
    expect(res.status).toBe(201)
    // Other routes keep the smaller cap; a batch past its own is refused too.
    const post = await c.call('POST', '/messages', { channel, text: 'a'.repeat(JSON_BODY_MAX) })
    expect(await refusal(post)).toEqual([413, 'too_large'])
    const over = await c.call('POST', '/tasks/batch', {
      channel,
      tasks: [{ text: 'a'.repeat(BATCH_BODY_MAX) }],
    })
    expect(await refusal(over)).toEqual([413, 'too_large'])
  })

  it('the session route refuses a body over 64 KB before reading a token', async () => {
    const res = await fetchWorker(`${ORIGIN}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(70 * 1024) }),
    })
    expect(await refusal(res)).toEqual([413, 'too_large'])
  })

  it('MCP and a held claim refuse oversized bodies in the Worker', async () => {
    const { token } = await person()
    const mcp = await fetchWorker(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: big(),
    })
    expect(mcp.status).toBe(413)
    expect(((await mcp.json()) as { error: { code: number } }).error.code).toBe(-32600)
    const claim = await fetchWorker(`${MOUNT}/tasks/claim`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ wait: 1, channel: 'x', pad: 'p'.repeat(70 * 1024) }),
    })
    expect(await refusal(claim)).toEqual([413, 'too_large'])
  })
})
