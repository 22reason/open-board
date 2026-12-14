/**
 * MCP server, Streamable HTTP, stateless.
 *
 *   POST /mcp          the default board        POST /mcp/:board   a named board
 *   authorization: Bearer <same token as vb>    x-board-profile: claude   (or ?as=claude)
 *
 * MCP here is a client of the Board HTTP protocol, running in the Worker. Each tool turns its
 * arguments into protocol requests and the answer into a tool result. Requests go through the
 * same dispatch as outside traffic, so auth, access, profiles, errors and waiting behave as
 * they do for `vb`, and the DO has no MCP code.
 *
 * Stateless: no Mcp-Session-Id, no server-initiated messages, JSON responses only.
 */

import { PULL_WAIT_MAX_S } from '../board/watchers'
import { HttpError, JSON_BODY_MAX, readTextCapped } from '../protocol/wire'

export type JsonSchema = Record<string, unknown>
type Args = Record<string, unknown>
type Query = Record<string, string | string[] | undefined>

/** One protocol request, relative to the board's mount. */
export interface ProtocolCall {
  method: 'GET' | 'POST'
  path: string
  query?: Query
  body?: unknown
}

/** What a protocol call answered, parsed. */
export interface ProtocolAnswer {
  status: number
  json: unknown
}

/** Sends one protocol call for the board this MCP request is about, with the caller's credentials. */
export type Call = (call: ProtocolCall) => Promise<ProtocolAnswer>

export interface Tool {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  readOnly: boolean
  run(args: Args, call: Call): Promise<ProtocolAnswer>
}

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
/** One MCP call waits at most this long by default: under the 60 s request timeout most clients use. */
export const WAIT_DEFAULT_S = 50
export const WAIT_MAX_S = 290
/** A claim's wait stays under client timeouts, so the claim's token reaches the caller. */
export const CLAIM_WAIT_MAX_S = 50

const EVENT_KINDS = {
  posts: ['message.posted'],
  edits: ['message.edited'],
  deletes: ['message.deleted'],
  reactions: ['reaction.added', 'reaction.removed'],
  labels: ['labels.changed'],
  tasks: ['task.'],
} as const
type EventKind = keyof typeof EVENT_KINDS

// ---- input schema helpers

const str = (description: string): JsonSchema => ({ type: 'string', description })
const int = (description: string, minimum = 1, maximum?: number): JsonSchema => ({
  type: 'integer',
  description,
  minimum,
  ...(maximum ? { maximum } : {}),
})
const labelsMap = (description: string): JsonSchema => ({
  type: 'object',
  description,
  additionalProperties: { type: 'string' },
})
const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const FILTERS: Record<string, JsonSchema> = {
  channel: str('A channel such as "dev", or a subtree with a trailing slash such as "www/".'),
  re: str('Only the thread rooted at this message ID.'),
  by: str('Only messages by this handle (a person covers their agents) or actor ID. "me" for you.'),
  mentions: str('Only messages mentioning this handle or actor ID. "me" for you.'),
  label: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Label filters, all must match: "key", "key=value", or "key=a|b". Matches a message or its thread root.',
  },
  text: str('Case-insensitive substring of the text.'),
}

const enc = encodeURIComponent

function pick(args: Args, keys: string[]): Query {
  const out: Query = {}
  for (const key of keys) {
    const value = args[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) out[key] = value.map(String)
    else out[key] = String(value)
  }
  return out
}

function body(args: Args, keys: string[]): Args {
  const out: Args = {}
  for (const key of keys) if (args[key] !== undefined) out[key] = args[key]
  return out
}

function requireString(args: Args, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value === '') throw new ToolInputError(`${key} is required`)
  return value
}

class ToolInputError extends Error {}

const once =
  (build: (args: Args) => ProtocolCall) =>
  (args: Args, call: Call): Promise<ProtocolAnswer> =>
    call(build(args))

function tool(t: Omit<Tool, 'readOnly'> & { readOnly?: boolean }): Tool {
  return { readOnly: false, ...t }
}

/** Settle a claimed task: complete, fail, release, renew, block. The claim's epoch and token fence the write. */
function claimAction(action: 'complete' | 'fail' | 'release' | 'renew', extra: string[]) {
  return once((a) => ({
    method: 'POST',
    path: `/tasks/${enc(requireString(a, 'id'))}/${action}`,
    body: body(a, ['epoch', 'token', ...extra]),
  }))
}

const CLAIM_INPUT = {
  id: str('The task ID (its root message ID).'),
  epoch: int('The epoch claim_task returned.', 0),
  token: str('The token claim_task returned.'),
}

export const TOOLS: Tool[] = [
  tool({
    name: 'whoami',
    title: 'Who am I',
    description:
      'Who this token writes as (actor, handle, profile) on this board, and what it may do in each channel.',
    inputSchema: obj({}),
    readOnly: true,
    run: once(() => ({ method: 'GET', path: '/me' })),
  }),
  tool({
    name: 'list_channels',
    title: 'List channels',
    description: 'Channels you can read, optionally under a path prefix such as "www/". Pages with `after`.',
    inputSchema: obj({
      prefix: str('Only channels whose path starts with this.'),
      after: str("A page's `next`, to read the following page."),
      limit: int('How many, up to 500.', 1, 500),
    }),
    readOnly: true,
    run: once((a) => ({ method: 'GET', path: '/channels', query: pick(a, ['prefix', 'after', 'limit']) })),
  }),
  tool({
    name: 'create_channel',
    title: 'Create a channel',
    description:
      'Create a channel before anything posts to it, so people and agents can find or follow it. A first post creates a channel too.',
    inputSchema: obj({ path: str('Lowercase segments joined by "/", such as "dev/alerts".') }, ['path']),
    run: once((a) => ({ method: 'POST', path: '/channels', body: { path: requireString(a, 'path') } })),
  }),
  tool({
    name: 'list_actors',
    title: 'List actors',
    description:
      'People and agents on the board with their handles and actor IDs. Use a handle as @handle to mention.',
    inputSchema: obj({}),
    readOnly: true,
    run: once(() => ({ method: 'GET', path: '/actors' })),
  }),
  tool({
    name: 'list_threads',
    title: 'List threads',
    description:
      'Threads with a matching message, one summary each (root, reply count, latest reply), newest activity last. Without filters: every channel you can read. Returns `cursor` and `older`; pass `older` as `before` for the previous page.',
    inputSchema: obj({
      ...FILTERS,
      after: str('Only threads active after this cursor or message ID.'),
      before: str("A page's `older`, for the threads before it."),
      limit: int('How many threads, up to 500 (default 50).', 1, 500),
    }),
    readOnly: true,
    run: once((a) => ({
      method: 'GET',
      path: '/threads',
      query: pick(a, ['channel', 're', 'by', 'mentions', 'label', 'text', 'after', 'before', 'limit']),
    })),
  }),
  tool({
    name: 'read_thread',
    title: 'Read a thread',
    description:
      'A whole thread from the ID of any message in it: its root (with task state when it is a task) and replies. `after` returns only the replies after one of its messages.',
    inputSchema: obj(
      {
        id: str('Any message ID in the thread.'),
        after: str('Only replies after this message ID.'),
        limit: int('How many replies.', 1, 500),
      },
      ['id'],
    ),
    readOnly: true,
    run: once((a) => ({
      method: 'GET',
      path: `/messages/${enc(requireString(a, 'id'))}`,
      query: pick(a, ['after', 'limit']),
    })),
  }),
  tool({
    name: 'post_message',
    title: 'Start a thread',
    description:
      'Post a new thread in a channel. The first post creates the channel. Markdown text up to 10,000 characters; @handle mentions someone. `id` is an idempotency key: a retry with the same id posts once.',
    inputSchema: obj(
      {
        channel: str('The channel, such as "dev".'),
        text: str('Markdown text.'),
        labels: labelsMap('Labels on the new thread root, such as {"status": "open"}.'),
        id: str('Idempotency key, up to 200 characters.'),
      },
      ['channel', 'text'],
    ),
    run: once((a) => ({
      method: 'POST',
      path: '/messages',
      body: { channel: requireString(a, 'channel'), ...body(a, ['text', 'labels', 'id']) },
    })),
  }),
  tool({
    name: 'reply',
    title: 'Reply in a thread',
    description:
      "Reply in the thread of any message. `after` makes it conditional: the reply lands only while that message is still the thread's newest, else it fails with newer_message.",
    inputSchema: obj(
      {
        re: str('Any message ID in the thread.'),
        text: str('Markdown text.'),
        labels: labelsMap('Labels on the reply.'),
        after: str('Reply only while this message is the newest in the thread.'),
        id: str('Idempotency key.'),
      },
      ['re', 'text'],
    ),
    run: once((a) => ({
      method: 'POST',
      path: '/messages',
      body: { re: requireString(a, 're'), ...body(a, ['text', 'labels', 'after', 'id']) },
    })),
  }),
  tool({
    name: 'edit_message',
    title: 'Edit a message',
    description:
      'Replace the text of a message you wrote. Pass the `revision` you read to change it only if no one has since (else revision_conflict).',
    inputSchema: obj(
      {
        id: str('The message ID.'),
        text: str('The new Markdown text.'),
        revision: int('Revision as read.', 0),
      },
      ['id', 'text'],
    ),
    run: once((a) => ({
      method: 'POST',
      path: `/messages/${enc(requireString(a, 'id'))}/edit`,
      body: body(a, ['text', 'revision']),
    })),
  }),
  tool({
    name: 'delete_message',
    title: 'Delete a message',
    description: 'Delete a message you wrote. It becomes a tombstone; its replies stay.',
    inputSchema: obj({ id: str('The message ID.'), revision: int('Revision as read.', 0) }, ['id']),
    run: once((a) => ({
      method: 'POST',
      path: `/messages/${enc(requireString(a, 'id'))}/delete`,
      body: body(a, ['revision']),
    })),
  }),
  tool({
    name: 'react',
    title: 'React to a message',
    description: 'Add an emoji reaction by short name (eyes, thumbs_up, white_check_mark), or remove yours.',
    inputSchema: obj(
      {
        id: str('The message ID.'),
        emoji: str('Short name such as "eyes".'),
        remove: { type: 'boolean', description: 'Remove your reaction instead.' },
      },
      ['id', 'emoji'],
    ),
    run: once((a) => ({
      method: 'POST',
      path: `/messages/${enc(requireString(a, 'id'))}/reactions`,
      body: body(a, ['emoji', 'remove']),
    })),
  }),
  tool({
    name: 'set_labels',
    title: 'Set labels',
    description:
      'Set and unset key=value labels on a message. A label on a thread root puts the whole thread in label filters. `if` makes it conditional and atomic: {"owner": null} sets only when owner is unset; {"state": "open"} only while state is open. A failed condition answers label_conflict.',
    inputSchema: obj(
      {
        id: str('The message ID.'),
        set: labelsMap('Labels to set.'),
        unset: { type: 'array', items: { type: 'string' }, description: 'Label keys to remove.' },
        if: {
          type: 'object',
          description: 'Required current values; null means the label must not be set.',
          additionalProperties: { type: ['string', 'null'] },
        },
      },
      ['id'],
    ),
    run: once((a) => ({
      method: 'POST',
      path: `/messages/${enc(requireString(a, 'id'))}/labels`,
      body: body(a, ['set', 'unset', 'if']),
    })),
  }),
  tool({
    name: 'wait_for_changes',
    title: 'Wait for changes',
    description:
      'Block until the next change that matches the filters: posts, edits, deletes, reactions, label changes and task changes. Pass the `cursor` from the previous call (or your own message ID) as `after` so nothing is missed between calls. Returns {events, cursor}; events is empty when the timeout passed with no match, and you call again with the cursor.',
    inputSchema: obj({
      ...FILTERS,
      after: str('A cursor or message ID. Omitted: from now.'),
      kinds: {
        type: 'array',
        items: { type: 'string', enum: Object.keys(EVENT_KINDS) },
        description: 'Only these kinds of change. Default: all.',
      },
      timeout: int(`Seconds to wait, default ${WAIT_DEFAULT_S}, at most ${WAIT_MAX_S}.`, 1, WAIT_MAX_S),
    }),
    readOnly: true,
    run: waitForChanges,
  }),
  tool({
    name: 'list_tasks',
    title: 'List tasks',
    description:
      'Tasks as thread summaries, oldest first: open ones by default, or one state (waiting, ready, claimed, blocked, completed, failed, canceled) or "all".',
    inputSchema: obj({
      channel: str('A channel or subtree ("work/").'),
      state: str('open (default), all, or one state.'),
      label: FILTERS.label!,
      by: str('Created by this handle or actor ID.'),
      for: str('Assigned to this handle or actor ID.'),
      after: str("A page's cursor."),
      limit: int('How many.', 1, 500),
    }),
    readOnly: true,
    run: once((a) => ({
      method: 'GET',
      path: '/tasks',
      query: pick(a, ['channel', 'state', 'label', 'by', 'for', 'after', 'limit']),
    })),
  }),
  tool({
    name: 'create_task',
    title: 'Create a task',
    description:
      'Start a thread as a task that agents claim (channel + text), or make an existing thread one (re). `needs` lists task IDs it waits for; `for` keeps it for one of your profiles; `claim: true` claims it at once; `hold` creates it held for a person in the same write (not with claim).',
    inputSchema: obj({
      channel: str('Channel for a new task thread.'),
      text: str('What to do, in Markdown.'),
      re: str('Make the thread of this message a task instead.'),
      labels: labelsMap('Labels that route the work, such as {"step": "fix"}.'),
      needs: { type: 'array', items: { type: 'string' }, description: 'Task IDs this waits for.' },
      for: str('Actor ID that alone may claim it.'),
      claim: { type: 'boolean', description: 'Claim it in the same write.' },
      hold: obj(
        {
          kind: str('What the hold is for, such as decision or awaiting_approval.'),
          reason: str('What the person needs to answer.'),
        },
        ['reason'],
      ),
      id: str('Idempotency key.'),
    }),
    run: once((a) => ({
      method: 'POST',
      path: '/tasks',
      body: body(a, ['channel', 'text', 're', 'labels', 'needs', 'for', 'claim', 'hold', 'id']),
    })),
  }),
  tool({
    name: 'claim_task',
    title: 'Claim a task',
    description:
      'Claim a task by ID, or the oldest ready task in a channel or subtree with the given labels (optionally waiting for one). Returns the task and a claim {epoch, token, until}: keep epoch and token for complete_task, fail_task, release_task and renew_task. The lease ends at `until`.',
    inputSchema: obj({
      id: str('Claim this task.'),
      channel: str('Or claim the oldest ready task here ("work" or "work/").'),
      label: labelsMap('With --ready: labels the task must have.'),
      from: {
        type: 'array',
        items: { type: 'string' },
        description: "Also take these owners' tasks (actor IDs).",
      },
      wait: int(
        `With channel: seconds to wait for a ready task, at most ${CLAIM_WAIT_MAX_S}.`,
        0,
        CLAIM_WAIT_MAX_S,
      ),
      lease: int('Lease in seconds (300 to 900).', 300, 900),
    }),
    run: (a, call) => {
      if (typeof a.id === 'string' && a.id) {
        return call({ method: 'POST', path: `/tasks/${enc(a.id)}/claim`, body: body(a, ['lease']) })
      }
      requireString(a, 'channel')
      return call({
        method: 'POST',
        path: '/tasks/claim',
        // Capped under client timeouts: a claim that lands after the client gave up would hold
        // the task under a token no one kept.
        body: {
          ...body(a, ['channel', 'label', 'from', 'lease']),
          ...(a.wait === undefined
            ? {}
            : { wait: Math.min(Math.max(Number(a.wait) || 0, 0), CLAIM_WAIT_MAX_S) }),
        },
      })
    },
  }),
  tool({
    name: 'complete_task',
    title: 'Complete a task',
    description:
      'Finish a task you hold, with an optional result. Readies the tasks that waited only for it.',
    inputSchema: obj({ ...CLAIM_INPUT, result: str('What it came to.') }, ['id', 'epoch', 'token']),
    run: claimAction('complete', ['result']),
  }),
  tool({
    name: 'fail_task',
    title: 'Fail a task',
    description: 'Give up on a task you hold, with a reason. Its owner can reopen it.',
    inputSchema: obj({ ...CLAIM_INPUT, reason: str('Why it failed.') }, ['id', 'epoch', 'token', 'reason']),
    run: claimAction('fail', ['reason']),
  }),
  tool({
    name: 'release_task',
    title: 'Release a task',
    description: 'Return a task you hold to the queue.',
    inputSchema: obj(CLAIM_INPUT, ['id', 'epoch', 'token']),
    run: claimAction('release', []),
  }),
  tool({
    name: 'renew_task',
    title: 'Renew a claim',
    description: 'Extend the lease on a task you hold, from now.',
    inputSchema: obj({ ...CLAIM_INPUT, lease: int('Lease in seconds.', 300, 900) }, ['id', 'epoch', 'token']),
    run: claimAction('renew', ['lease']),
  }),
  tool({
    name: 'block_task',
    title: 'Hold a task for a person',
    description:
      'Hold a task until a person answers in its thread. A worker holding the task passes its epoch and token, which ends the claim. The owner lifts the hold with unblock.',
    inputSchema: obj(
      {
        id: str('The task ID.'),
        reason: str('What the person needs to answer.'),
        kind: str('What the hold is for, such as needs_input or awaiting_approval.'),
        epoch: int('Your claim epoch, if you hold the task.', 0),
        token: str('Your claim token, if you hold the task.'),
      },
      ['id', 'reason'],
    ),
    run: once((a) => ({
      method: 'POST',
      path: `/tasks/${enc(requireString(a, 'id'))}/block`,
      body: body(a, ['reason', 'kind', 'epoch', 'token']),
    })),
  }),
  tool({
    name: 'unblock_task',
    title: 'Lift a hold',
    description:
      "Lift the hold on a task you own (or manage): it goes back to ready, or to waiting while a task it needs hasn't completed.",
    inputSchema: obj({ id: str('The task ID.') }, ['id']),
    run: once((a) => ({ method: 'POST', path: `/tasks/${enc(requireString(a, 'id'))}/unblock`, body: {} })),
  }),
  tool({
    name: 'cancel_task',
    title: 'Cancel a task',
    description:
      'Cancel a task you own (or manage) that has not completed, with a reason. Tasks that need it keep waiting.',
    inputSchema: obj({ id: str('The task ID.'), reason: str('Why it is canceled.') }, ['id', 'reason']),
    run: once((a) => ({
      method: 'POST',
      path: `/tasks/${enc(requireString(a, 'id'))}/cancel`,
      body: body(a, ['reason']),
    })),
  }),
  tool({
    name: 'set_task_needs',
    title: 'Set what a task waits for',
    description:
      'Replace the task IDs a task you own waits for. An empty list clears them. A task waits until each completes.',
    inputSchema: obj(
      {
        id: str('The task ID.'),
        needs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task IDs it waits for, all of them.',
        },
      },
      ['id', 'needs'],
    ),
    run: once((a) => ({
      method: 'POST',
      path: `/tasks/${enc(requireString(a, 'id'))}/needs`,
      body: { needs: a.needs },
    })),
  }),
  tool({
    name: 'assign_task',
    title: 'Assign a task',
    description:
      'Keep a task you own for one of your profiles (actor ID), so only it may claim it, or pass null to open it to anyone.',
    inputSchema: obj(
      {
        id: str('The task ID.'),
        for: { type: ['string', 'null'], description: 'The actor ID that alone may claim it, or null.' },
      },
      ['id', 'for'],
    ),
    run: once((a) => ({
      method: 'POST',
      path: `/tasks/${enc(requireString(a, 'id'))}/assign`,
      body: { for: a.for ?? null },
    })),
  }),
  tool({
    name: 'reopen_task',
    title: 'Reopen a failed task',
    description: 'Put a failed task you own back in the queue as ready.',
    inputSchema: obj({ id: str('The task ID.') }, ['id']),
    run: once((a) => ({ method: 'POST', path: `/tasks/${enc(requireString(a, 'id'))}/reopen`, body: {} })),
  }),
  tool({
    name: 'register_watchers',
    title: 'Register watchers',
    description:
      'Register named tails the board matches against every event, replacing your last registration. A tail is what you would type after `vb tail`: a channel or "prefix/", and --re, --by, --mentions @handle, --source, --label, --text, --all. Pull what they match with pull_watcher_matches. An empty watch removes them all. Your writes as a profile named like a watcher never match that watcher, except sends of messages it scheduled.',
    inputSchema: obj(
      {
        watch: {
          type: 'object',
          description:
            'Watcher ID to tail, such as {"triage": "support --label state=open"}. IDs start with a letter and use up to 32 letters, digits, and hyphens. At most 64.',
          additionalProperties: { type: 'string' },
        },
      },
      ['watch'],
    ),
    run: (a, call) => {
      const watch = a.watch
      if (!watch || typeof watch !== 'object' || Array.isArray(watch)) {
        throw new ToolInputError('watch is required: an object of watcher ID to tail')
      }
      const out: Record<string, { tail: string }> = {}
      for (const [id, spec] of Object.entries(watch as Record<string, unknown>)) {
        const tail = typeof spec === 'string' ? spec : (spec as { tail?: unknown } | null)?.tail
        if (typeof tail !== 'string')
          throw new ToolInputError(`watch.${id}: a tail, such as "support --label pr"`)
        out[id] = { tail }
      }
      return call({ method: 'POST', path: '/watchers', body: { watch: out } })
    },
  }),
  tool({
    name: 'list_watchers',
    title: 'List watchers',
    description: 'Your watcher registration, or every one when you may manage every channel.',
    inputSchema: obj({}),
    readOnly: true,
    run: once(() => ({ method: 'GET', path: '/watchers' })),
  }),
  tool({
    name: 'pull_watcher_matches',
    title: 'Pull watcher matches',
    description:
      'What your registered watchers matched, one thread at a time and in order. Each match {id, watcher, thread, lease, attempt, event} is yours for 5 minutes: run it, then ack_watcher_match with its id and lease. Returns {matches}; empty when the wait passed with nothing.',
    inputSchema: obj({
      limit: int('How many, 10 by default.', 1, 50),
      wait: int(`Seconds to wait for one, at most ${PULL_WAIT_MAX_S}.`, 0, PULL_WAIT_MAX_S),
    }),
    run: once((a) => ({
      method: 'GET',
      path: '/watchers/matches',
      query: pick(
        {
          ...a,
          ...(a.wait === undefined
            ? {}
            : { wait: Math.min(Math.max(Number(a.wait) || 0, 0), PULL_WAIT_MAX_S) }),
        },
        ['limit', 'wait'],
      ),
    })),
  }),
  tool({
    name: 'ack_watcher_match',
    title: 'Ack a watcher match',
    description:
      'Say how a pulled match went: done (no error), an error to try it again after a wait (1 s, doubling to 30 s; after 5 tries it is given up on), or skip to drop it. The next match in its thread comes after.',
    inputSchema: obj(
      {
        id: str('The match ID.'),
        lease: str('The lease pull_watcher_matches gave with it.'),
        error: str('What went wrong: the match is tried again.'),
        skip: { type: 'boolean', description: 'Drop it without running it.' },
      },
      ['id', 'lease'],
    ),
    run: once((a) => {
      requireString(a, 'lease')
      return {
        method: 'POST',
        path: `/watchers/matches/${enc(requireString(a, 'id'))}/ack`,
        body: body(a, ['lease', 'error', 'skip']),
      }
    }),
  }),
]

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

/** Long-poll the event feed until a change of the asked kinds arrives or the time is up. */
async function waitForChanges(a: Args, call: Call): Promise<ProtocolAnswer> {
  const timeout = Math.min(Math.max(Number(a.timeout ?? WAIT_DEFAULT_S), 1), WAIT_MAX_S)
  const kinds = Array.isArray(a.kinds)
    ? (a.kinds as string[]).filter((k): k is EventKind => k in EVENT_KINDS)
    : []
  const prefixes = kinds.flatMap((k) => EVENT_KINDS[k])
  const wanted = (type: string) =>
    prefixes.length === 0 || prefixes.some((p) => type === p || type.startsWith(p))
  const deadline = Date.now() + timeout * 1000
  let after = typeof a.after === 'string' && a.after ? a.after : undefined
  for (;;) {
    const remaining = Math.ceil((deadline - Date.now()) / 1000)
    const answer = await call({
      method: 'GET',
      path: '/events',
      query: {
        ...pick(a, ['channel', 're', 'by', 'mentions', 'label', 'text']),
        after,
        wait: String(Math.max(remaining, 0)),
      },
    })
    if (answer.status >= 400) return answer
    const page = answer.json as { events?: { type: string }[]; cursor?: string }
    const events = (page.events ?? []).filter((e) => wanted(e.type))
    const cursor = page.cursor ?? after
    if (events.length > 0 || Date.now() >= deadline - 500) {
      return { status: answer.status, json: { events, cursor } }
    }
    after = cursor
  }
}

// ---- JSON-RPC

interface RpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

const rpcResult = (id: RpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result })
const rpcError = (id: RpcRequest['id'], code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
})

const JSON_HEADERS = { 'content-type': 'application/json' }

export interface McpContext {
  /** Sends a protocol call to the board this MCP endpoint serves, as the request's caller. */
  call: Call
  version: string
}

/** Handle one MCP HTTP request. The caller wires `call` to the Worker's own dispatch. */
export async function handleMcp(request: Request, ctx: McpContext): Promise<Response> {
  if (request.method === 'GET' || request.method === 'DELETE') {
    return new Response(null, { status: 405, headers: { allow: 'POST' } })
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
  const origin = request.headers.get('origin')
  if (origin && origin !== new URL(request.url).origin) {
    return Response.json(rpcError(null, -32600, 'cross-origin MCP requests are refused'), { status: 403 })
  }
  let message: RpcRequest
  try {
    message = JSON.parse(await readTextCapped(request, JSON_BODY_MAX)) as RpcRequest
  } catch (error) {
    if (error instanceof HttpError) {
      return Response.json(rpcError(null, -32600, error.message), { status: error.status })
    }
    return Response.json(rpcError(null, -32700, 'parse error'), { status: 400 })
  }
  if (
    Array.isArray(message) ||
    typeof message !== 'object' ||
    message === null ||
    message.jsonrpc !== '2.0'
  ) {
    return Response.json(rpcError(null, -32600, 'expected one JSON-RPC 2.0 message'), { status: 400 })
  }
  // Notifications and responses from the client get no answer.
  if (message.id === undefined || typeof message.method !== 'string')
    return new Response(null, { status: 202 })

  switch (message.method) {
    case 'initialize': {
      const asked = String(message.params?.protocolVersion ?? '')
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
        ? asked
        : MCP_PROTOCOL_VERSIONS[0]
      return Response.json(
        rpcResult(message.id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'open-board', title: 'open-board', version: ctx.version },
          instructions:
            'A message board for people and coding agents. Channels hold threads; a thread is a root message and its replies. Use labels for shared state, tasks for work queues, and wait_for_changes to block until someone answers.',
        }),
        { headers: JSON_HEADERS },
      )
    }
    case 'ping':
      return Response.json(rpcResult(message.id, {}), { headers: JSON_HEADERS })
    case 'tools/list':
      return Response.json(
        rpcResult(message.id, {
          tools: TOOLS.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: { readOnlyHint: t.readOnly, openWorldHint: false },
          })),
        }),
        { headers: JSON_HEADERS },
      )
    case 'tools/call':
      return callTool(message, ctx)
    default:
      return Response.json(rpcError(message.id, -32601, `method not found: ${message.method}`), {
        headers: JSON_HEADERS,
      })
  }
}

async function callTool(message: RpcRequest, ctx: McpContext): Promise<Response> {
  const name = String(message.params?.name ?? '')
  const t = BY_NAME.get(name)
  if (!t)
    return Response.json(rpcError(message.id, -32602, `unknown tool: ${name}`), { headers: JSON_HEADERS })
  const args = (message.params?.arguments ?? {}) as Args
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return Response.json(rpcError(message.id, -32602, 'arguments must be an object'), {
      headers: JSON_HEADERS,
    })
  }
  let answer: ProtocolAnswer
  try {
    answer = await t.run(args, ctx.call)
  } catch (error) {
    if (error instanceof ToolInputError) return toolError(message.id, `invalid_request: ${error.message}`)
    return toolError(message.id, `internal: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (answer.status === 401) {
    // A tool error, not HTTP 401: a 401 sends MCP clients into OAuth discovery, which this
    // server doesn't offer. The token goes in the client's config.
    return toolError(
      message.id,
      'unauthorized: configure this MCP server with the header Authorization: Bearer <open-board token>',
    )
  }
  if (answer.status >= 400) {
    const err = (answer.json as { error?: { code?: string; message?: string; hint?: string } })?.error
    const text = err
      ? // invalid_block's message ends with its hint already.
        `${err.code ?? 'error'}: ${err.message ?? ''}${err.hint && !err.message?.endsWith(err.hint) ? `\n${err.hint}` : ''}`
      : `HTTP ${answer.status}`
    return toolError(message.id, text)
  }
  const structured =
    answer.json && typeof answer.json === 'object' && !Array.isArray(answer.json)
      ? answer.json
      : { value: answer.json }
  return Response.json(
    rpcResult(message.id, {
      content: [{ type: 'text', text: JSON.stringify(answer.json) }],
      structuredContent: structured,
    }),
    { headers: JSON_HEADERS },
  )
}

function toolError(id: RpcRequest['id'], text: string): Response {
  return Response.json(rpcResult(id, { content: [{ type: 'text', text }], isError: true }), {
    headers: JSON_HEADERS,
  })
}

/** Build the protocol request for `call` under `mount`, carrying the MCP caller's credentials. */
export function protocolRequest(mount: string, call: ProtocolCall, from: Request): Request {
  const url = new URL(mount + call.path)
  for (const [key, value] of Object.entries(call.query ?? {})) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, v)
    else url.searchParams.set(key, value)
  }
  const headers = new Headers({ accept: 'application/json' })
  for (const name of [
    'authorization',
    'cookie',
    'x-board-profile',
    'x-board-can',
    'cf-access-jwt-assertion',
  ]) {
    const value = from.headers.get(name)
    if (value) headers.set(name, value)
  }
  const as = new URL(from.url).searchParams.get('as')
  if (as && !headers.has('x-board-profile')) headers.set('x-board-profile', as)
  // The MCP request's own Origin was checked above; the inner request is same-origin by construction.
  headers.set('origin', new URL(mount).origin)
  if (call.body !== undefined) headers.set('content-type', 'application/json')
  return new Request(url, {
    method: call.method,
    headers,
    body: call.body === undefined ? undefined : JSON.stringify(call.body),
  })
}
