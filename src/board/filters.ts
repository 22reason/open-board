/**
 * The protocol's filters (`channel`, `re`, `by`, `mentions`, `label`, `from`, `text`), parsed
 * once and used two ways:
 *
 *   matchEvent    live feed and backlog: an event matches when its message matched before
 *                 OR after it (a subscriber sees messages enter and leave its view). Both read
 *                 the facets the log keeps on each event, so backlog and live agree.
 *   threadQuery   GET /threads (and GET /tasks later): SQL over current projections, paged by activity
 *
 * GET /messages takes no filters; it has its own parser in messages.ts.
 *
 * All pure. Handle -> actor resolution (`by=ada`, `mentions=me`) happens before matching, in
 * `resolve`, which needs the actors table and the caller; the matchers see actor ID lists.
 */

import { HttpError } from '../protocol/wire'
import { type Access, isChannel, type SqlFragment } from './access'
import type { Committed, Facet, Seq } from './log'

export type ChannelSel = { exact: string } | { subtree: string } // 'www' | 'www/' (subtree includes 'www')

export type LabelCond = { key: string; values?: string[] } // `key`, `key=v`, `key=a|b`

export interface Filter {
  channel?: ChannelSel
  re?: Seq
  by?: string // as written: actor id or handle
  mentions?: string // as written: handle, actor id, `me`, or an email
  labels: LabelCond[] // repeated `label` params: AND
  from?: string // sync key or 'board'. Every message here is from 'board'.
  text?: string // 1-200 chars, case-insensitive substring, % and _ literal
}

/** A Filter with handles resolved against the actors this caller can see. */
export interface ResolvedFilter {
  channel?: ChannelSel
  re?: Seq
  by?: string[] // empty: matches nothing
  mentions?: string[]
  mentionsRaw?: string // lowercased `@[as-written]`, matched in text
  labels: LabelCond[]
  from?: string
  text?: string // lowercased
}

export const LABEL_KEY = /^[a-z0-9][a-z0-9_.-]*$/

const invalid = (message: string) => new HttpError(400, 'invalid_request', message)

/** From a query string. Unknown params are the caller's problem (each route lists what it takes). 400 invalid_request. */
export function parseFilter(q: URLSearchParams): Filter {
  const f: Filter = { labels: [] }
  const channel = q.get('channel')
  if (channel !== null) {
    const subtree = channel.endsWith('/')
    const path = subtree ? channel.slice(0, -1) : channel
    if (!isChannel(path))
      throw invalid(`channel: ${JSON.stringify(channel)} isn't a channel or a subtree (www/)`)
    f.channel = subtree ? { subtree: path } : { exact: path }
  }
  const re = q.get('re')
  if (re !== null) {
    if (!/^[1-9]\d{0,14}$/.test(re)) throw invalid(`re: ${JSON.stringify(re)} isn't a message ID`)
    f.re = Number(re) as Seq
  }
  const by = q.get('by')
  if (by !== null) {
    if (!by || by.length > 300) throw invalid('by: an actor ID or a handle')
    f.by = by.replace(/^@/, '')
  }
  const mentions = q.get('mentions')
  if (mentions !== null) {
    if (!mentions || mentions.length > 300) throw invalid('mentions: a handle, an actor ID, or me')
    f.mentions = mentions.replace(/^@\[?/, '').replace(/\]$/, '')
  }
  for (const raw of q.getAll('label')) f.labels.push(parseLabel(raw))
  if (f.labels.length > 16) throw invalid('label: at most 16')
  const from = q.get('from')
  if (from !== null) {
    if (from.length < 1 || from.length > 165) throw invalid('from: a sync key, or board')
    f.from = from
  }
  const text = q.get('text')
  if (text !== null) {
    if (text.length < 1 || text.length > 200) throw invalid('text: 1 to 200 characters')
    f.text = text
  }
  return f
}

export function parseLabel(raw: string): LabelCond {
  const eq = raw.indexOf('=')
  const key = eq === -1 ? raw : raw.slice(0, eq)
  if (key.length > 64 || !LABEL_KEY.test(key))
    throw invalid(`label: ${JSON.stringify(key)} isn't a label key`)
  if (eq === -1) return { key }
  const values = raw.slice(eq + 1).split('|')
  if (values.some((v) => v.length > 256)) throw invalid('label: a value is at most 256 characters')
  return { key, values }
}

/**
 * `by=ada` and `mentions=ada`: a handle or ID covers that actor's ID, and a person's covers their
 * agents'. `me` is the caller's handle and ID. An email or a handle no one has matches as written.
 */
export function resolve(
  filter: Filter,
  me: string,
  resolveHandle: (value: string) => string[],
): ResolvedFilter {
  const { by, mentions, text, ...rest } = filter
  const out: ResolvedFilter = { ...rest }
  const ids = (value: string) => resolveHandle(value === 'me' ? me : value)
  if (by !== undefined) out.by = ids(by)
  if (mentions !== undefined) {
    out.mentions = ids(mentions)
    out.mentionsRaw = `@[${mentions === 'me' ? me : mentions}]`.toLowerCase()
  }
  if (text !== undefined) out.text = text.normalize('NFC').toLowerCase()
  return out
}

/** No message-level filters: every message in the channel selection matches. */
export function messageFiltersEmpty(f: ResolvedFilter): boolean {
  return (
    f.by === undefined &&
    f.mentions === undefined &&
    f.labels.length === 0 &&
    f.from === undefined &&
    f.text === undefined
  )
}

export function filtersEmpty(f: ResolvedFilter): boolean {
  return messageFiltersEmpty(f) && f.channel === undefined && f.re === undefined
}

function labelHolds(cond: LabelCond, labels: Record<string, string> | null): boolean {
  if (!labels || !Object.hasOwn(labels, cond.key)) return false
  return cond.values === undefined || cond.values.includes(labels[cond.key]!)
}

/** One message's state against the message-level filters (not channel/re: those never change). */
export function matchFacet(f: ResolvedFilter, facet: Facet | null): boolean {
  if (!facet) return messageFiltersEmpty(f)
  if (f.by && !f.by.includes(facet.author)) return false
  if (
    f.mentions &&
    !facet.mentions.some((m) => f.mentions!.includes(m)) &&
    !facet.text.includes(f.mentionsRaw!)
  ) {
    return false
  }
  for (const cond of f.labels) {
    if (!labelHolds(cond, facet.labels) && !labelHolds(cond, facet.rootLabels)) return false
  }
  if (f.text !== undefined && !facet.text.includes(f.text)) return false
  if (f.from !== undefined && f.from !== 'board') return false
  return true
}

export function channelMatches(sel: ChannelSel | undefined, channel: string): boolean {
  if (!sel) return true
  if ('exact' in sel) return channel === sel.exact
  return channel === sel.subtree || channel.startsWith(`${sel.subtree}/`)
}

/**
 * Feed visibility + filter for one committed event and one reader.
 *  - unreadable channel: false (the reader still gets the cursor tick)
 *  - no-message events (channel.created, actor.seen): only with no filters and read everywhere
 *  - bookkeeping: only with `all`
 *  - else channel/re on the event's columns, then the facets before || after
 */
export function matchEvent(f: ResolvedFilter, all: boolean, access: Access, c: Committed): boolean {
  if (c.bookkeeping && !all) return false
  if (c.channel !== null && !access.readable(c.channel)) return false
  if (c.messageId === null) return filtersEmpty(f) && access.everywhere('read')
  if (c.channel === null || !channelMatches(f.channel, c.channel)) return false
  if (f.re !== undefined && c.threadId !== f.re) return false
  return matchFacet(f, c.before) || matchFacet(f, c.after)
}

/** A `before` from a page's `older`: `<last_seq>.<root_id>`. */
export function parseOlder(value: string): { lastSeq: Seq; rootId: Seq } {
  const m = /^(\d{1,15})\.(\d{1,15})$/.exec(value)
  if (!m) throw new HttpError(400, 'invalid_cursor', `before: ${JSON.stringify(value)} isn't a page's older`)
  return { lastSeq: Number(m[1]) as Seq, rootId: Number(m[2]) as Seq }
}

/**
 * GET /threads. A thread is in when any of its live messages matches the message-level filters
 * (labels: on the message or its root). Ordered by (last_seq, root_id). Selects root_id, last_seq;
 * newest first without `after` (the caller reverses it), oldest first with it.
 */
export function threadQuery(
  f: ResolvedFilter,
  access: Access,
  page: { after?: Seq; before?: { lastSeq: Seq; rootId: Seq }; limit: number },
  extra?: SqlFragment,
): SqlFragment {
  const where: string[] = []
  const params: (string | number)[] = []
  const readable = access.sqlReadable('t.channel')
  where.push(readable.sql)
  params.push(...readable.params)
  if (f.channel) {
    if ('exact' in f.channel) {
      where.push('t.channel = ?')
      params.push(f.channel.exact)
    } else {
      where.push('(t.channel = ? OR (t.channel > ? AND t.channel < ?))')
      params.push(f.channel.subtree, `${f.channel.subtree}/`, `${f.channel.subtree}0`)
    }
  }
  if (f.re !== undefined) {
    where.push('t.root_id = ?')
    params.push(f.re)
  }
  if (!messageFiltersEmpty(f)) {
    const m: string[] = ['m.thread_id = t.root_id', 'm.deleted_at IS NULL']
    if (f.by) {
      m.push(f.by.length ? `m.author IN (${f.by.map(() => '?').join(',')})` : '0')
      params.push(...f.by)
    }
    if (f.mentions) {
      const list = f.mentions.length
        ? `EXISTS (SELECT 1 FROM mentions x WHERE x.message_id = m.id AND x.actor IN (${f.mentions.map(() => '?').join(',')}))`
        : '0'
      m.push(`(${list} OR instr(m.search, ?) > 0)`)
      params.push(...f.mentions, f.mentionsRaw!)
    }
    for (const cond of f.labels) {
      const values = cond.values ? ` AND l.value IN (${cond.values.map(() => '?').join(',')})` : ''
      m.push(
        `(EXISTS (SELECT 1 FROM labels l WHERE l.message_id = m.id AND l.key = ?${values}) OR EXISTS (SELECT 1 FROM labels l WHERE l.message_id = t.root_id AND l.key = ?${values}))`,
      )
      params.push(cond.key, ...(cond.values ?? []), cond.key, ...(cond.values ?? []))
    }
    if (f.text !== undefined) {
      m.push('instr(m.search, ?) > 0')
      params.push(f.text)
    }
    if (f.from !== undefined && f.from !== 'board') m.push('0')
    where.push(`EXISTS (SELECT 1 FROM messages m WHERE ${m.join(' AND ')})`)
  }
  if (extra) {
    where.push(extra.sql)
    params.push(...extra.params)
  }
  let order: string
  if (page.after !== undefined) {
    where.push('t.last_seq > ?')
    params.push(page.after)
    order = 'ORDER BY t.last_seq, t.root_id'
  } else {
    if (page.before) {
      where.push('(t.last_seq < ? OR (t.last_seq = ? AND t.root_id < ?))')
      params.push(page.before.lastSeq, page.before.lastSeq, page.before.rootId)
    }
    order = 'ORDER BY t.last_seq DESC, t.root_id DESC'
  }
  params.push(page.limit)
  return {
    sql: `SELECT t.root_id AS root_id, t.last_seq AS last_seq FROM threads t WHERE ${where.join(' AND ')} ${order} LIMIT ?`,
    params,
  }
}
