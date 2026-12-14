import { describe, expect, it } from 'vitest'
import type { ActorId, PrincipalId } from '../../src/board/auth'
import type { Seq } from '../../src/board/log'
import { nextSlot, parseTiming } from '../../src/board/schedules'
import {
  batchPlan,
  EDITED_REASON,
  leaseMs,
  type TaskCommand,
  type TaskRow,
  transition,
  type Who,
} from '../../src/board/tasks'
import { HttpError } from '../../src/protocol/wire'

const NOW = 1_800_000_000_000
const later = NOW + 60_000
const earlier = NOW - 1

function row(extra: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 7 as Seq,
    channel: 'work',
    state: 'ready',
    owner: 'ob:user:a' as PrincipalId,
    by: 'ob:user:a' as ActorId,
    for: null,
    needs: [],
    epoch: 0,
    claim: null,
    blocked: null,
    result: null,
    reason: null,
    ...extra,
  }
}

const claimed = (until = later, epoch = 1) =>
  row({ state: 'claimed', epoch, claim: { actor: 'ob:user:b' as ActorId, tokenHash: 'h', until } })

function who(extra: Partial<Who> = {}): Who {
  return {
    actor: 'ob:user:a' as ActorId,
    principal: 'ob:user:a' as PrincipalId,
    asProfile: false,
    manage: false,
    write: true,
    label: true,
    by: { actor: 'ob:user:a', principal: 'ob:user:a', profile: null },
    ...extra,
  }
}
const stranger = who({ actor: 'ob:user:b' as ActorId, principal: 'ob:user:b' as PrincipalId })
const proof = { epoch: 1, tokenHash: 'h' }

/** The event types a command appends, or the error code it throws. */
function run(r: TaskRow, cmd: TaskCommand, w: Who | null = who()): string[] | string {
  try {
    return transition(r, cmd, w, NOW).map((d) => d.type)
  } catch (e) {
    if (e instanceof HttpError) return e.code
    throw e
  }
}

const needsCmd = (ids: number[], completed: boolean, acyclic = () => {}): TaskCommand => ({
  kind: 'needs',
  resolve: () => ({ ids: ids as Seq[], completed }),
  acyclic,
})

describe('transition', () => {
  const cases: [string, TaskRow, TaskCommand, Who | null, string[] | string][] = [
    [
      'claims a ready task',
      row(),
      { kind: 'claim', tokenHash: 'x', until: later },
      stranger,
      ['task.claimed'],
    ],
    [
      'claims over a lapsed claim, expiring it first',
      claimed(earlier),
      { kind: 'claim', tokenHash: 'x', until: later },
      stranger,
      ['task.expired', 'task.claimed'],
    ],
    [
      'refuses a live claim',
      claimed(),
      { kind: 'claim', tokenHash: 'x', until: later },
      stranger,
      'task_claimed',
    ],
    [
      'refuses a waiting task',
      row({ state: 'waiting', needs: [3 as Seq] }),
      { kind: 'claim', tokenHash: 'x', until: later },
      stranger,
      'task_waiting',
    ],
    [
      'refuses a task assigned to another',
      row({ for: 'ob:user:a+bot' as ActorId }),
      { kind: 'claim', tokenHash: 'x', until: later },
      stranger,
      'task_assigned',
    ],
    [
      'refuses a claim without label',
      row(),
      { kind: 'claim', tokenHash: 'x', until: later },
      { ...stranger, label: false },
      'forbidden',
    ],
    ['renews with the claim', claimed(), { kind: 'renew', proof, until: later }, stranger, ['task.renewed']],
    [
      'fences a stale epoch',
      claimed(later, 2),
      { kind: 'complete', proof, result: null },
      stranger,
      'claim_lost',
    ],
    [
      'fences another token',
      claimed(),
      { kind: 'complete', proof: { epoch: 1, tokenHash: 'other' }, result: null },
      stranger,
      'claim_lost',
    ],
    ['fences a lapsed claim', claimed(earlier), { kind: 'release', proof }, stranger, 'claim_lost'],
    ['completes', claimed(), { kind: 'complete', proof, result: 'ok' }, stranger, ['task.completed']],
    ['fails', claimed(), { kind: 'fail', proof, reason: 'no' }, stranger, ['task.failed']],
    [
      'blocks by its claim',
      claimed(),
      { kind: 'block', reason: 'r', blockKind: null, proof },
      stranger,
      ['task.blocked'],
    ],
    [
      'blocks by its owner',
      row(),
      { kind: 'block', reason: 'r', blockKind: 'review' },
      who(),
      ['task.blocked'],
    ],
    [
      "won't block over a live claim",
      claimed(),
      { kind: 'block', reason: 'r', blockKind: null },
      who(),
      'task_claimed',
    ],
    [
      'refuses a stranger',
      row(),
      { kind: 'block', reason: 'r', blockKind: null },
      stranger,
      'task_not_owned',
    ],
    [
      'lets manage do what an owner does',
      row(),
      { kind: 'cancel', reason: 'r' },
      { ...stranger, manage: true },
      ['task.canceled'],
    ],
    [
      'refuses an owner profile that did not make it',
      row(),
      { kind: 'cancel', reason: 'r' },
      who({ actor: 'ob:user:a+other' as ActorId, asProfile: true }),
      'task_not_owned',
    ],
    [
      'unblocks to ready',
      row({ state: 'blocked', blocked: { kind: null, reason: 'r' } }),
      { kind: 'unblock', needsCompleted: () => true },
      who(),
      ['task.unblocked'],
    ],
    [
      'unblocks into ready when its needs completed',
      row({ state: 'blocked', needs: [3 as Seq], blocked: { kind: null, reason: 'r' } }),
      { kind: 'unblock', needsCompleted: () => true },
      who(),
      ['task.unblocked', 'task.ready'],
    ],
    ['unblocks nothing when not held', row(), { kind: 'unblock', needsCompleted: () => true }, who(), []],
    ['reopens a failed task', row({ state: 'failed' }), { kind: 'reopen' }, who(), ['task.reopened']],
    [
      "won't reopen a completed task",
      row({ state: 'completed' }),
      { kind: 'reopen' },
      who(),
      'task_finished',
    ],
    ['assigns a profile', row(), { kind: 'assign', for: 'ob:user:a+bot' }, who(), ['task.assigned']],
    [
      'assigns the same profile as a no-op',
      row({ for: 'ob:user:a+bot' as ActorId }),
      { kind: 'assign', for: 'ob:user:a+bot' },
      who(),
      [],
    ],
    ['refuses another principal', row(), { kind: 'assign', for: 'ob:user:b+bot' }, who(), 'invalid_request'],
    ['sets needs, waiting', row(), needsCmd([3], false), who(), ['task.needs_changed']],
    [
      'sets needs already done, then ready',
      row(),
      needsCmd([3], true),
      who(),
      ['task.needs_changed', 'task.ready'],
    ],
    ['keeps the same needs as a no-op', row({ needs: [3 as Seq] }), needsCmd([3], false), who(), []],
    ["won't change needs under a live claim", claimed(), needsCmd([3], false), who(), 'task_claimed'],
    [
      'expires a lapsed claim before changing needs',
      claimed(earlier),
      needsCmd([3], false),
      who(),
      ['task.expired', 'task.needs_changed'],
    ],
    [
      'refuses a cycle',
      row(),
      needsCmd([3], false, () => {
        throw new HttpError(400, 'invalid_needs', 'cycle')
      }),
      who(),
      'invalid_needs',
    ],
    ['holds an edited root', claimed(), { kind: 'edited' }, stranger, ['task.blocked']],
    ['leaves a finished task edited', row({ state: 'completed' }), { kind: 'edited' }, stranger, []],
    ['cancels on delete', row(), { kind: 'deleted' }, stranger, ['task.canceled']],
    ['expires a lapsed claim', claimed(earlier), { kind: 'expire' }, null, ['task.expired']],
    ['leaves a live claim', claimed(), { kind: 'expire' }, null, []],
  ]
  for (const [name, r, cmd, w, out] of cases) it(name, () => expect(run(r, cmd, w)).toEqual(out))

  it('keeps the token out of the payload, its hash private', () => {
    const [d] = transition(row(), { kind: 'claim', tokenHash: 'hash', until: later }, stranger, NOW)
    expect(d!.payload).toMatchObject({ id: '7', epoch: 1 })
    expect(JSON.stringify(d!.payload)).not.toContain('hash')
    expect(d!.private).toEqual({ tokenHash: 'hash' })
  })

  it('marks an edit hold with its kind and reason', () => {
    const [d] = transition(row(), { kind: 'edited' }, stranger, NOW)
    expect(d!.payload).toMatchObject({ kind: 'edited', reason: EDITED_REASON })
  })
})

describe('batchPlan', () => {
  const code = (f: () => unknown) => {
    try {
      f()
      return null
    } catch (e) {
      return (e as HttpError).code
    }
  }
  it('resolves keys to indexes and ignores task IDs', () => {
    expect(
      batchPlan([{ key: 'a' }, { key: 'b', needs: [{ key: 'a' }, '12'] }, { needs: [{ key: 'b' }] }]),
    ).toEqual([[], [0], [1]])
  })
  it('refuses a repeated key, an unknown key, itself, and a cycle', () => {
    expect(code(() => batchPlan([{ key: 'a' }, { key: 'a' }]))).toBe('invalid_needs')
    expect(code(() => batchPlan([{ needs: [{ key: 'x' }] }]))).toBe('invalid_needs')
    expect(code(() => batchPlan([{ key: 'a', needs: [{ key: 'a' }] }]))).toBe('invalid_needs')
    expect(
      code(() =>
        batchPlan([
          { key: 'a', needs: [{ key: 'c' }] },
          { key: 'b', needs: [{ key: 'a' }] },
          { key: 'c', needs: [{ key: 'b' }] },
        ]),
      ),
    ).toBe('invalid_needs')
  })
})

describe('leaseMs', () => {
  it('defaults to 900 s, caps at 900 s, refuses outside 30 to 3600 s', () => {
    expect(leaseMs(undefined)).toBe(900_000)
    expect(leaseMs(60)).toBe(60_000)
    expect(leaseMs(3600)).toBe(900_000)
    expect(() => leaseMs(29)).toThrow(HttpError)
    expect(() => leaseMs(3601)).toThrow(HttpError)
  })
})

describe('schedule timing', () => {
  const MIN = 60_000
  it('parses in, at, and every with a stop', () => {
    expect(parseTiming({ in: '30m' }, NOW)).toEqual({
      firstAt: NOW + 30 * MIN,
      everyMs: null,
      untilAt: null,
      times: null,
    })
    const at = new Date(NOW + 3_600_000).toISOString()
    expect(parseTiming({ at }, NOW).firstAt).toBe(NOW + 3_600_000)
    expect(parseTiming({ every: '1h', times: 3 }, NOW)).toEqual({
      firstAt: NOW + 60 * MIN,
      everyMs: 60 * MIN,
      untilAt: null,
      times: 3,
    })
    expect(parseTiming({ every: '1h', for: '1d' }, NOW).untilAt).toBe(NOW + 60 * MIN + 86_400_000)
  })
  it('refuses contradictions and the far future', () => {
    const bad = [
      {},
      { in: '1m', at: new Date(NOW + MIN).toISOString() },
      { in: '1m', times: 2 },
      { every: '1h', times: 2, for: '1d' },
      { every: '30s' },
      { in: '400d' },
      { at: '2026-01-01' },
      { at: new Date(NOW - 3_600_000).toISOString() },
      { in: '10x' },
    ]
    for (const input of bad) expect(() => parseTiming(input, NOW), JSON.stringify(input)).toThrow(HttpError)
  })
  it('steps to the next slot after now, skipping missed ones, and stops', () => {
    const t = { firstAt: NOW, everyMs: MIN, untilAt: null, times: null }
    expect(nextSlot(t, 0, NOW, NOW)).toBe(NOW + MIN)
    expect(nextSlot(t, 0, NOW, NOW + 5.5 * MIN)).toBe(NOW + 6 * MIN)
    expect(nextSlot({ ...t, times: 2 }, 1, NOW, NOW)).toBeNull()
    expect(nextSlot({ ...t, untilAt: NOW + 30_000 }, 0, NOW, NOW)).toBeNull()
    expect(nextSlot({ ...t, everyMs: null }, 0, NOW, NOW)).toBeNull()
  })
})
