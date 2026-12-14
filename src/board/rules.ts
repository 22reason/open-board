/**
 * Channel rules: what a thread's root must be in a channel (POST /_ob/rules, open-board's own).
 * Owns tables: rules (side table, written here), channel_numbers (a projection the Messages
 * reducer keeps; read here).
 *
 * One rule per channel pattern: an exact channel, a subtree (`inbox/`, which covers `inbox`
 * too), or `*`. The most specific pattern decides alone, as in `can` maps. A rule says:
 *
 *   root.task    any (default) | task (made with POST /tasks) | held (POST /tasks with hold)
 *   root.blocks  schemas the root must carry a block of, at least one: `name` (any version) or
 *                `name@version`. Checked when a root is made and on every edit of it.
 *   root.number  a new root gets `board.number`: 1 + the last number given in its exact channel,
 *                in the write that posts it, so numbers have no gaps and never repeat.
 *
 * Rules check roots from when they are set; roots made before stay as they are. Replies are
 * never checked. A board with no rules behaves exactly as before.
 */

import { parseSchemaId } from '@vercel/board/schemas'
import { HttpError, type WireBlock } from '../protocol/wire'
import { isChannel } from './access'
import type { Caller } from './auth'

export const MAX_RULES = 256
export const MAX_RULE_BLOCKS = 16
export const NUMBER_LABEL = 'board.number'

export type RootTask = 'any' | 'task' | 'held'
/** What a write makes a root as: a plain post, a task, or a task created held. */
export type RootShape = 'post' | 'task' | 'held'

export interface RootRule {
  task: RootTask
  blocks: string[]
  number: boolean
}

export interface RuleView {
  channel: string
  root: RootRule
  by: string
  at: string
}

interface RuleRow {
  channel: string
  root: string
  by_actor: string
  at: number
  [key: string]: SqlStorageValue
}

const view = (r: RuleRow): RuleView => ({
  channel: r.channel,
  root: JSON.parse(r.root) as RootRule,
  by: r.by_actor,
  at: new Date(r.at).toISOString(),
})

export function isRulePattern(p: string): boolean {
  if (p === '*') return true
  return isChannel(p.endsWith('/') ? p.slice(0, -1) : p)
}

/** The patterns that could decide for `channel`, most specific first. */
export function candidates(channel: string): string[] {
  const parts = channel.split('/')
  const out = [channel]
  for (let n = parts.length; n >= 1; n--) out.push(`${parts.slice(0, n).join('/')}/`)
  out.push('*')
  return out
}

const blockId = (entry: string) => (entry.includes('@') ? entry : `${entry}@<version>`)

/** Whether a block of schema `name@version` is one `entry` asks for. */
const carries = (entry: string, block: WireBlock) =>
  entry.includes('@') ? entry === `${block.schema}@${block.version}` : entry === block.schema

export class Rules {
  constructor(
    private sql: SqlStorage,
    private deps: {
      /** A schema name or `name@version` the board has (built-in or registered). */
      knows(entry: string): boolean
    },
  ) {}

  /**
   * GET /_ob/rules. The rules for channels the caller reads (a subtree's by its base, `*` always),
   * so a list names no channel the caller can't see. Manage at '*' sees them all.
   */
  list(caller: Caller): { rules: RuleView[] } {
    const all = caller.access.everywhere('manage')
    const shown = (pattern: string) =>
      all || pattern === '*' || caller.access.readable(pattern.endsWith('/') ? pattern.slice(0, -1) : pattern)
    return {
      rules: this.sql
        .exec<RuleRow>('SELECT * FROM rules ORDER BY channel')
        .toArray()
        .filter((r) => shown(r.channel))
        .map(view),
    }
  }

  /** POST /_ob/rules. Needs manage at '*'. Replaces the pattern's rule. */
  set(caller: Caller, channel: string, root: Partial<RootRule>): { rule: RuleView } {
    this.mayManage(caller)
    if (!isRulePattern(channel)) {
      throw new HttpError(
        400,
        'invalid_request',
        'channel: a rule is for a channel, a subtree ending in / (inbox/), or *',
      )
    }
    const blocks = [...new Set(root.blocks ?? [])]
    for (const entry of blocks) {
      const id = entry.includes('@') ? parseSchemaId(entry) : parseSchemaId(`${entry}@1`)
      if (!id) {
        throw new HttpError(
          400,
          'invalid_request',
          `root.blocks: ${JSON.stringify(entry)} names no schema: give a name (bb.ask) or name@version (bb.ask@1)`,
        )
      }
      if (!this.deps.knows(entry)) {
        throw new HttpError(
          400,
          'schema_not_found',
          `root.blocks: this board has no schema ${entry}: register it first`,
        )
      }
    }
    const rule: RootRule = { task: root.task ?? 'any', blocks, number: root.number ?? false }
    const existing = this.sql.exec('SELECT 1 FROM rules WHERE channel = ?', channel).toArray().length > 0
    if (!existing) {
      const count = this.sql.exec<{ n: number }>('SELECT count(*) AS n FROM rules').one().n
      if (count >= MAX_RULES) {
        throw new HttpError(400, 'invalid_request', `a board has at most ${MAX_RULES} rules`)
      }
    }
    this.sql.exec(
      `INSERT INTO rules (channel, root, by_actor, at) VALUES (?, ?, ?, ?)
       ON CONFLICT (channel) DO UPDATE SET root = excluded.root, by_actor = excluded.by_actor, at = excluded.at`,
      channel,
      JSON.stringify(rule),
      caller.actor.id,
      Date.now(),
    )
    return { rule: view(this.sql.exec<RuleRow>('SELECT * FROM rules WHERE channel = ?', channel).one()) }
  }

  /** POST /_ob/rules/delete. Needs manage at '*'. A pattern with no rule: { deleted: false }. */
  delete(caller: Caller, channel: string): { deleted: boolean } {
    this.mayManage(caller)
    const had = this.sql.exec('SELECT 1 FROM rules WHERE channel = ?', channel).toArray().length > 0
    if (had) this.sql.exec('DELETE FROM rules WHERE channel = ?', channel)
    return { deleted: had }
  }

  private mayManage(caller: Caller): void {
    if (!caller.access.everywhere('manage')) {
      throw new HttpError(403, 'forbidden', "this token can't change rules: it needs manage at *")
    }
  }

  /** The rule that decides for `channel`, and its pattern; null when none does. */
  ruleFor(sql: SqlStorage, channel: string): { pattern: string; root: RootRule } | null {
    const patterns = candidates(channel)
    const rows = sql
      .exec<RuleRow>(
        `SELECT channel, root FROM rules WHERE channel IN (${patterns.map(() => '?').join(', ')})`,
        ...patterns,
      )
      .toArray()
    if (!rows.length) return null
    const best = patterns.find((p) => rows.some((r) => r.channel === p))!
    return { pattern: best, root: JSON.parse(rows.find((r) => r.channel === best)!.root) as RootRule }
  }

  /**
   * A new root in `channel` made as `shape`, carrying `blocks`: 400 rule_failed when its rule
   * refuses it. Answers whether the root gets a number.
   */
  checkRoot(sql: SqlStorage, channel: string, shape: RootShape, blocks: WireBlock[]): { number: boolean } {
    const rule = this.ruleFor(sql, channel)
    if (!rule) return { number: false }
    const { root, pattern } = rule
    const fixes: string[] = []
    if (root.task === 'task' && shape === 'post')
      fixes.push('make it with POST /tasks (create_task over MCP)')
    if (root.task === 'held' && shape !== 'held') {
      fixes.push('make it with POST /tasks and hold: {kind, reason} (create_task with hold over MCP)')
    }
    if (!this.hasBlock(root, blocks)) fixes.push(`put ${this.blockWords(root)} in the text`)
    if (fixes.length) throw failed(`${describe(pattern, root)}: ${fixes.join(', and ')}`)
    return { number: root.number }
  }

  /** An edit of a root in `channel` leaving `blocks`: 400 rule_failed when its rule needs a block. */
  checkEdit(sql: SqlStorage, channel: string, blocks: WireBlock[]): void {
    const rule = this.ruleFor(sql, channel)
    if (!rule || this.hasBlock(rule.root, blocks)) return
    throw failed(
      `${describe(rule.pattern, rule.root)}: keep ${this.blockWords(rule.root)} in the text when you edit it`,
    )
  }

  /** Making an existing thread a task, as `shape`. Its root was made already, so only the task part counts. */
  checkTask(sql: SqlStorage, channel: string, shape: RootShape): void {
    const rule = this.ruleFor(sql, channel)
    if (!rule) return
    if (rule.root.task === 'held' && shape !== 'held') {
      throw failed(`${describe(rule.pattern, rule.root)}: pass hold: {kind, reason} to make it a task`)
    }
  }

  /** The number the next numbered root in `channel` gets. Read inside the write that posts it. */
  nextNumber(sql: SqlStorage, channel: string): number {
    const row = sql
      .exec<{ last: number }>('SELECT last FROM channel_numbers WHERE channel = ?', channel)
      .toArray()[0]
    return (row?.last ?? 0) + 1
  }

  private hasBlock(root: RootRule, blocks: WireBlock[]): boolean {
    return root.blocks.length === 0 || blocks.some((b) => root.blocks.some((entry) => carries(entry, b)))
  }

  private blockWords(root: RootRule): string {
    const ids = root.blocks.map((e) => `\`\`\`json#${blockId(e)}`)
    return ids.length === 1 ? `a ${ids[0]} block` : `a block of one of ${ids.join(', ')}`
  }
}

function describe(pattern: string, root: RootRule): string {
  const where = pattern === '*' ? 'roots on this board' : `roots in ${pattern}`
  const what = root.task === 'held' ? 'are tasks created held' : 'are tasks'
  const blocks =
    root.blocks.length === 0
      ? ''
      : root.blocks.length === 1
        ? `a ${root.blocks[0]} block`
        : `a block of ${root.blocks.slice(0, -1).join(', ')} or ${root.blocks.at(-1)}`
  if (root.task === 'any') return `${where} carry ${blocks}`
  return `${where} ${what}${blocks ? ` with ${blocks}` : ''}`
}

const failed = (message: string) => new HttpError(400, 'rule_failed', message)
