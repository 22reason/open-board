import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type { BoardDO } from '../../src/board/do'
import { client, person, refusal, unique } from './helpers'

const board = () => env.BOARD.get(env.BOARD.idFromName('board:general'))

async function events(c: ReturnType<typeof client>, id: string): Promise<string[]> {
  const { events } = await c.get(`/events?re=${id}&all=true&last=100`)
  return events
    .filter((e: { type: string }) => e.type.startsWith('task.'))
    .map((e: { type: string }) => e.type)
}

describe('tasks', () => {
  it('runs a task from claim to completion, with the root view and label in step', async () => {
    const c = client((await person()).token)
    const channel = unique('work')
    const made = await c.post('/tasks', { channel, text: 'do it' })
    const id = made.task.id
    expect(made.task.task).toMatchObject({ state: 'ready', epoch: 0, claim: null })
    expect(made.task.labels['board.task']).toBe('ready')

    const { claim } = await c.post(`/tasks/${id}/claim`, { lease: 60 })
    expect(claim).toMatchObject({ epoch: 1 })
    expect(claim.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const root = (await c.get(`/messages/${id}`)).message
    expect(root.task.state).toBe('claimed')
    expect(root.labels['board.task']).toBe('claimed')

    const done = await c.post(`/tasks/${id}/complete`, { epoch: 1, token: claim.token, result: 'shipped' })
    expect(done.task.task).toMatchObject({ state: 'completed', result: 'shipped', claim: null })
    expect(await events(c, id)).toEqual(['task.created', 'task.claimed', 'task.completed'])
  })

  it('fences a stale claim: a new epoch or another token is claim_lost', async () => {
    const c = client((await person()).token)
    const { task } = await c.post('/tasks', { channel: unique('work'), text: 't' })
    const first = (await c.post(`/tasks/${task.id}/claim`, {})).claim
    expect(await refusal(await c.call('POST', `/tasks/${task.id}/claim`, {}))).toEqual([409, 'task_claimed'])
    const wrong = await c.call('POST', `/tasks/${task.id}/complete`, { epoch: 1, token: 'x'.repeat(43) })
    expect(await refusal(wrong)).toEqual([409, 'claim_lost'])
    await c.post(`/tasks/${task.id}/release`, { epoch: 1, token: first.token })
    const second = (await c.post(`/tasks/${task.id}/claim`, {})).claim
    expect(second.epoch).toBe(2)
    const stale = await c.call('POST', `/tasks/${task.id}/complete`, { epoch: 1, token: first.token })
    expect(await refusal(stale)).toEqual([409, 'claim_lost'])
  })

  it('lets one of three claims land', async () => {
    const c = client((await person()).token)
    const { task } = await c.post('/tasks', { channel: unique('race'), text: 't' })
    const results = await Promise.all([1, 2, 3].map(() => c.call('POST', `/tasks/${task.id}/claim`, {})))
    const codes = await Promise.all(results.map(async (r) => (r.ok ? '200' : (await refusal(r)).join(' '))))
    expect(codes.sort()).toEqual(['200', '409 task_claimed', '409 task_claimed'])
  })

  it('lets one of three claim-next calls take the one ready task', async () => {
    const c = client((await person()).token)
    const channel = unique('race')
    const { task } = await c.post('/tasks', { channel, text: 't' })
    const answers = await Promise.all([1, 2, 3].map(() => c.post('/tasks/claim', { channel })))
    expect(answers.filter((a) => a.task !== null).map((a) => a.task.id)).toEqual([task.id])
  })

  it('waits for needs, then readies the dependent', async () => {
    const c = client((await person()).token)
    const channel = unique('work')
    const a = (await c.post('/tasks', { channel, text: 'a' })).task
    const b = (await c.post('/tasks', { channel, text: 'b', needs: [a.id] })).task
    expect(b.task).toMatchObject({ state: 'waiting', needs: [a.id] })
    expect(await refusal(await c.call('POST', `/tasks/${b.id}/claim`, {}))).toEqual([409, 'task_waiting'])
    const cycle = await c.call('POST', `/tasks/${a.id}/needs`, { needs: [b.id] })
    expect(await refusal(cycle)).toEqual([400, 'invalid_needs'])
    const { claim } = await c.post(`/tasks/${a.id}/claim`, {})
    await c.post(`/tasks/${a.id}/complete`, { epoch: claim.epoch, token: claim.token })
    expect((await c.get(`/messages/${b.id}`)).message.task.state).toBe('ready')
    expect(await events(c, b.id)).toEqual(['task.created', 'task.ready'])
    const listed = await c.get(`/tasks?needs=${a.id}&state=all`)
    expect(listed.tasks.map((t: { message: { id: string } }) => t.message.id)).toEqual([b.id])
  })

  it('creates a batch with keys, once per id', async () => {
    const c = client((await person()).token)
    const channel = unique('work')
    const body = {
      channel,
      id: unique('batch'),
      tasks: [
        { key: 'build', text: 'build' },
        { key: 'test', text: 'test', needs: [{ key: 'build' }] },
      ],
    }
    const first = await c.post('/tasks/batch', body)
    expect(first.tasks.map((t: { task: { state: string } }) => t.task.state)).toEqual(['ready', 'waiting'])
    expect(first.tasks[1].task.needs).toEqual([first.tasks[0].id])
    const again = await c.post('/tasks/batch', body)
    expect(again.tasks.map((t: { id: string }) => t.id)).toEqual(first.tasks.map((t: { id: string }) => t.id))
    const changed = await c.call('POST', '/tasks/batch', { ...body, tasks: [{ text: 'other' }] })
    expect((await refusal(changed))[0]).toBe(409)
    expect((await c.get(`/tasks/batch/${body.id}`)).tasks).toHaveLength(2)
  })

  it("answers a batch's tasks only where the caller reads now", async () => {
    const { token } = await person()
    const c = client(token)
    const channel = unique('ops')
    const body = { channel, id: unique('batch'), tasks: [{ text: 'secret ops task' }] }
    const made = await c.post('/tasks/batch', body)
    expect(made.tasks).toHaveLength(1)
    const narrowed = client(token, undefined, { 'x-board-can': `${unique('dev')}=read` })
    expect((await narrowed.get(`/tasks/batch/${body.id}`)).tasks).toEqual([])
    expect(await refusal(await narrowed.call('POST', '/tasks/batch', body))).toEqual([403, 'forbidden'])
    const blind = client(token, undefined, { 'x-board-can': `${channel}=post` })
    expect((await blind.post('/tasks/batch', body)).tasks).toEqual([])
    await c.post(`/messages/${made.tasks[0].id}/delete`, {})
    expect((await c.get(`/tasks/batch/${body.id}`)).tasks).toEqual([])
  })

  it('holds a task when someone else edits its root, and cancels it when the root goes', async () => {
    const owner = client((await person()).token)
    const author = client((await person()).token)
    const channel = unique('work')
    const mine = (await owner.post('/tasks', { channel, text: 'v1' })).task
    await owner.post(`/messages/${mine.id}/edit`, { text: 'v2' })
    expect((await owner.get(`/messages/${mine.id}`)).message.task.state).toBe('ready')

    // A task of someone else's thread: its author isn't the task's owner.
    const { message } = await author.post('/messages', { channel, text: 'v1' })
    const { claim } = await owner.post('/tasks', { re: message.id, claim: true })
    await author.post(`/messages/${message.id}/edit`, { text: 'v2' })
    const held = (await owner.get(`/messages/${message.id}`)).message.task
    expect(held).toMatchObject({ state: 'blocked', blocked: { kind: 'edited' }, claim: null })
    const late = await owner.call('POST', `/tasks/${message.id}/complete`, { epoch: 1, token: claim.token })
    expect(await refusal(late)).toEqual([409, 'claim_lost'])

    await owner.post(`/tasks/${message.id}/unblock`, {})
    await author.post(`/messages/${message.id}/delete`, {})
    const listed = await owner.get(`/tasks?channel=${channel}&state=all`)
    expect(listed.tasks.map((t: { message: { id: string } }) => t.message.id)).toEqual([mine.id])
    expect((await events(owner, message.id)).at(-1)).toBe('task.canceled')
  })

  it('expires a lapsed claim on the alarm', async () => {
    const c = client((await person()).token)
    const { task, claim } = await c.post('/tasks', {
      channel: unique('work'),
      text: 't',
      claim: true,
      lease: 30,
    })
    expect(claim.epoch).toBe(1)
    await runInDurableObject(board(), async (_do: BoardDO, state) => {
      state.storage.sql.exec(
        'UPDATE tasks SET claim_until = ? WHERE id = ?',
        Date.now() - 1000,
        Number(task.id),
      )
    })
    expect(await runDurableObjectAlarm(board())).toBe(true)
    expect((await c.get(`/messages/${task.id}`)).message.task).toMatchObject({ state: 'ready', claim: null })
    expect(await events(c, task.id)).toEqual(['task.created', 'task.claimed', 'task.expired'])
  })

  it('holds a claim with wait in the Worker until a task is ready', async () => {
    const c = client((await person()).token)
    const channel = unique('wait')
    const started = Date.now()
    const empty = await c.post('/tasks/claim', { channel, wait: 1 })
    expect(empty).toEqual({ task: null })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)

    const waiting = c.post('/tasks/claim', { channel, wait: 10 })
    await new Promise((r) => setTimeout(r, 200))
    const { task } = await c.post('/tasks', { channel, text: 'late' })
    const got = await waiting
    expect(got.task.id).toBe(task.id)
    expect(got.claim.epoch).toBe(1)
  })

  it('checks bodies: a lease out of range, a reserved hold kind, both or neither of epoch and token', async () => {
    const c = client((await person()).token)
    const { task } = await c.post('/tasks', { channel: unique('work'), text: 't' })
    const codes = await Promise.all(
      [
        c.call('POST', `/tasks/${task.id}/claim`, { lease: 10 }),
        c.call('POST', `/tasks/${task.id}/block`, { reason: 'r', kind: 'edited' }),
        c.call('POST', `/tasks/${task.id}/block`, { reason: 'r', epoch: 1 }),
        c.call('POST', '/tasks', { channel: 'x', text: 't', lease: 60 }),
        c.call('POST', '/tasks/claim', { channel: 'x', latest: true }),
      ].map(async (r) => refusal(await r)),
    )
    expect(codes.map((c) => c[0])).toEqual([400, 400, 400, 400, 400])
  })
})

describe('tasks created held', () => {
  it('creates and blocks in one write, then unblocks to ready', async () => {
    const c = client((await person()).token)
    const channel = unique('held')
    const made = await c.post('/tasks', {
      channel,
      text: 'pick one',
      hold: { kind: 'decision', reason: 'Which way?' },
    })
    expect(made.task.task).toMatchObject({
      state: 'blocked',
      blocked: { kind: 'decision', reason: 'Which way?' },
      claim: null,
    })
    expect(made.task.labels['board.task']).toBe('blocked')
    const { events: all } = await c.get(`/events?re=${made.task.id}&all=true&last=100`)
    const tasky = all.filter((e: { type: string }) => e.type.startsWith('task.'))
    expect(tasky.map((e: { type: string }) => e.type)).toEqual(['task.created', 'task.blocked'])
    // One write: the post, task.created and task.blocked sit next to each other in the log.
    const posted = all.find((e: { type: string }) => e.type === 'message.posted')
    expect(tasky.map((e: { cursor: string }) => Number(e.cursor))).toEqual([
      Number(posted.cursor) + 1,
      Number(posted.cursor) + 2,
    ])
    expect(await refusal(await c.call('POST', `/tasks/${made.task.id}/claim`, {}))).toEqual([
      409,
      'task_blocked',
    ])
    const lifted = await c.post(`/tasks/${made.task.id}/unblock`, {})
    expect(lifted.task.task.state).toBe('ready')
  })

  it('refuses hold with claim, and checks the hold like /block does', async () => {
    const c = client((await person()).token)
    const channel = unique('held')
    const both = await c.call('POST', '/tasks', { channel, text: 't', claim: true, hold: { reason: 'r' } })
    expect(await refusal(both)).toEqual([400, 'invalid_request'])
    expect(
      await refusal(await c.call('POST', '/tasks', { channel, text: 't', hold: { reason: ' ' } })),
    ).toEqual([400, 'invalid_request'])
    expect(
      await refusal(
        await c.call('POST', '/tasks', { channel, text: 't', hold: { kind: 'edited', reason: 'r' } }),
      ),
    ).toEqual([400, 'invalid_request'])
    // Nothing was made.
    expect((await c.get(`/tasks?channel=${channel}&state=all`)).tasks).toEqual([])
  })

  it('holds batch items and tasks that wait, and readies them in order', async () => {
    const c = client((await person()).token)
    const channel = unique('held')
    const { tasks } = await c.post('/tasks/batch', {
      channel,
      tasks: [
        { key: 'a', text: 'first' },
        { text: 'second', needs: [{ key: 'a' }], hold: { kind: 'approval', reason: 'ok?' } },
        { text: 'third', hold: { reason: 'later' } },
      ],
    })
    expect(tasks.map((t: { task: { state: string } }) => t.task.state)).toEqual([
      'ready',
      'blocked',
      'blocked',
    ])
    expect(tasks[1].task.blocked).toEqual({ kind: 'approval', reason: 'ok?' })
    // Unblocked while its need is open, it waits; once that completes, it is ready.
    expect((await c.post(`/tasks/${tasks[1].id}/unblock`, {})).task.task.state).toBe('waiting')
    const { claim } = await c.post(`/tasks/${tasks[0].id}/claim`, {})
    await c.post(`/tasks/${tasks[0].id}/complete`, { epoch: claim.epoch, token: claim.token })
    expect((await c.get(`/messages/${tasks[1].id}`)).message.task.state).toBe('ready')
  })

  it('makes an existing thread a task held', async () => {
    const c = client((await person()).token)
    const { message } = await c.post('/messages', { channel: unique('held'), text: 'old' })
    const made = await c.post('/tasks', { re: message.id, hold: { reason: 'look' } })
    expect(made.task.task).toMatchObject({ state: 'blocked', blocked: { kind: null, reason: 'look' } })
  })
})
