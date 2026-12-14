/**
 * What a caller may do, channel by channel. Pure; no I/O.
 *
 * open-board keeps no grants (every grant route answers 501 `no_grants`). A principal's
 * access is its own `can` map, set by an admin in the Directory (people default to
 * everything, like the protocol's g1), intersected with any `x-board-can` the request
 * carries. Same pattern rules as the protocol: exact channel, then the longest subtree
 * (`www/`), then `*`; the most specific pattern decides alone.
 *
 * The same compiled Access answers both per-channel checks (writes) and an SQL predicate
 * (list reads), so "what you can't read answers 404 / is left out" has one source.
 */

import { HttpError } from '../protocol/wire'

export const PERMISSIONS = ['read', 'post', 'react', 'label', 'sync', 'manage'] as const
export type Permission = (typeof PERMISSIONS)[number]

/** `*`, an exact channel `feedback`, or a subtree `feedback/`. */
export type Pattern = string & { readonly __pattern: unique symbol }

/** As written by an admin or in x-board-can: 'all', a list (= `*`), or pattern -> 'all' | list. */
export type Can = 'all' | Permission[] | Record<string, 'all' | Permission[]>

export interface SqlFragment {
  sql: string
  params: (string | number)[]
}

export interface Access {
  /** True when nothing narrows it: every permission everywhere. */
  readonly full: boolean
  can(permission: Permission, channel: string): boolean
  readable(channel: string): boolean
  /** In every channel, including ones that don't exist yet (bookkeeping events, all actors). */
  everywhere(permission: Permission): boolean
  /** At `pattern` and at every more specific pattern under it (a grant's reach). */
  under(permission: Permission, pattern: string): boolean
  /** GET /me's `can`, implications included. */
  summary(): Record<string, Permission[]>
  /** Keep only what both allow. Never widens. */
  narrow(other: Access): Access
  /** In at least one channel or pattern. Picks 403 over an empty answer; not exact for narrowed callers. */
  anywhere(permission: Permission): boolean
  /** `column` readable, as SQL: one CASE per part, sorted by specificity, ANDed. */
  sqlReadable(column: string): SqlFragment
  /** `column` where `permission` holds, as SQL. */
  sqlCan(permission: Permission, column: string): SqlFragment
  /** JSON-safe form for a live socket's attachment, rebuilt with compileFrom after hibernation. */
  toJSON(): Can[]
}

const CHANNEL = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/

export function isChannel(path: string): boolean {
  return path.length <= 2048 && CHANNEL.test(path)
}

function isPattern(p: string): boolean {
  if (p === '*') return true
  return isChannel(p.endsWith('/') ? p.slice(0, -1) : p)
}

/** react, label, sync imply read; manage implies everything. */
function expand(perms: 'all' | readonly string[]): Set<Permission> {
  if (perms === 'all') return new Set(PERMISSIONS)
  const out = new Set<Permission>()
  for (const p of perms) {
    if (!(PERMISSIONS as readonly string[]).includes(p)) {
      throw new HttpError(400, 'invalid_request', `can: unknown permission ${JSON.stringify(p)}`)
    }
    if (p === 'manage') return new Set(PERMISSIONS)
    out.add(p as Permission)
    if (p === 'react' || p === 'label' || p === 'sync') out.add('read')
  }
  return out
}

const sorted = (set: Set<Permission>): Permission[] => PERMISSIONS.filter((p) => set.has(p))

interface Rules {
  star: Set<Permission> | null
  exact: Map<string, Set<Permission>>
  /** Subtree base ('www' for 'www/'), longest first. */
  subtrees: [string, Set<Permission>][]
}

function rulesOf(can: Can): Rules {
  const map: Record<string, 'all' | readonly string[]> =
    can === 'all'
      ? { '*': 'all' }
      : Array.isArray(can)
        ? { '*': can }
        : (can as Record<string, 'all' | string[]>)
  if (typeof map !== 'object' || map === null)
    throw new HttpError(400, 'invalid_request', 'can: expected a map')
  const rules: Rules = { star: null, exact: new Map(), subtrees: [] }
  for (const [pattern, perms] of Object.entries(map)) {
    if (!isPattern(pattern))
      throw new HttpError(400, 'invalid_request', `can: bad pattern ${JSON.stringify(pattern)}`)
    if (perms !== 'all' && !Array.isArray(perms)) {
      throw new HttpError(400, 'invalid_request', `can: ${pattern} needs "all" or a list`)
    }
    const set = expand(perms)
    if (pattern === '*') rules.star = set
    else if (pattern.endsWith('/')) rules.subtrees.push([pattern.slice(0, -1), set])
    else rules.exact.set(pattern, set)
  }
  rules.subtrees.sort((a, b) => b[0].length - a[0].length)
  return rules
}

function lookup(rules: Rules, channel: string): Set<Permission> | null {
  const exact = rules.exact.get(channel)
  if (exact) return exact
  for (const [base, set] of rules.subtrees) if (channel === base || channel.startsWith(`${base}/`)) return set
  return rules.star
}

/** What a rule set gives at a pattern itself: the rule written for it, else what covers it. */
function atPattern(rules: Rules, pattern: string): Set<Permission> {
  if (pattern === '*') return rules.star ?? new Set()
  if (pattern.endsWith('/')) {
    const base = pattern.slice(0, -1)
    const own = rules.subtrees.find(([b]) => b === base)
    if (own) return own[1]
    for (const [b, set] of rules.subtrees) if (base.startsWith(`${b}/`)) return set
    return rules.star ?? new Set()
  }
  return lookup(rules, pattern) ?? new Set()
}

/** The pattern that would decide for `pattern` if it weren't there: its nearest covering one. */
function parentOf(pattern: string, patterns: string[]): string | null {
  if (pattern === '*') return null
  const base = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern
  let best: string | null = null
  for (const p of patterns) {
    if (p === pattern || p === '*' || !p.endsWith('/')) continue
    const b = p.slice(0, -1)
    const covers = pattern.endsWith('/') ? base.startsWith(`${b}/`) : base === b || base.startsWith(`${b}/`)
    if (covers && (best === null || b.length > best.length - 1)) best = p
  }
  return best ?? (patterns.includes('*') ? '*' : null)
}

class Compiled implements Access {
  private parts: { can: Can; rules: Rules }[]
  readonly full: boolean

  constructor(parts: { can: Can; rules: Rules }[]) {
    this.parts = parts
    this.full = parts.every(
      (p) =>
        p.rules.exact.size === 0 &&
        p.rules.subtrees.length === 0 &&
        (p.rules.star?.size ?? 0) === PERMISSIONS.length,
    )
  }

  can(permission: Permission, channel: string): boolean {
    return this.parts.every((p) => lookup(p.rules, channel)?.has(permission) ?? false)
  }

  readable(channel: string): boolean {
    return this.can('read', channel)
  }

  everywhere(permission: Permission): boolean {
    return this.parts.every(
      (p) =>
        (p.rules.star?.has(permission) ?? false) &&
        [...p.rules.exact.values(), ...p.rules.subtrees.map(([, s]) => s)].every((s) => s.has(permission)),
    )
  }

  under(permission: Permission, pattern: string): boolean {
    const base = pattern === '*' ? null : pattern.endsWith('/') ? pattern.slice(0, -1) : pattern
    const inside = (channel: string) =>
      base === null || channel === base || (pattern.endsWith('/') && channel.startsWith(`${base}/`))
    return this.parts.every(
      ({ rules }) =>
        atPattern(rules, pattern).has(permission) &&
        [...rules.exact].every(([c, set]) => !inside(c) || set.has(permission)) &&
        rules.subtrees.every(([b, set]) => !inside(b) || set.has(permission)),
    )
  }

  summary(): Record<string, Permission[]> {
    const patterns = new Set<string>()
    for (const { rules } of this.parts) {
      if (rules.star) patterns.add('*')
      for (const k of rules.exact.keys()) patterns.add(k)
      for (const [b] of rules.subtrees) patterns.add(`${b}/`)
    }
    const raw = new Map<string, Set<Permission>>()
    for (const pattern of patterns) {
      let set = new Set<Permission>(PERMISSIONS)
      for (const { rules } of this.parts) {
        const at = atPattern(rules, pattern)
        set = new Set([...set].filter((p) => at.has(p)))
      }
      raw.set(pattern, set)
    }
    // Drop entries that say what their covering pattern already says, and an empty `*`.
    const all = [...raw.keys()]
    const out: Record<string, Permission[]> = {}
    const order = all.sort((a, b) => (a === '*' ? -1 : b === '*' ? 1 : a.localeCompare(b)))
    for (const pattern of order) {
      const set = raw.get(pattern)!
      const parent = parentOf(pattern, all)
      const inherited = parent ? raw.get(parent)! : new Set<Permission>()
      const same = set.size === inherited.size && [...set].every((p) => inherited.has(p))
      if (same && (pattern !== '*' || set.size === 0)) continue
      out[pattern] = sorted(set)
    }
    return out
  }

  narrow(other: Access): Access {
    return compileFrom([...this.toJSON(), ...other.toJSON()])
  }

  anywhere(permission: Permission): boolean {
    return this.parts.every(
      (p) =>
        (p.rules.star?.has(permission) ?? false) ||
        [...p.rules.exact.values(), ...p.rules.subtrees.map(([, s]) => s)].some((s) => s.has(permission)),
    )
  }

  sqlReadable(column: string): SqlFragment {
    return this.sqlCan('read', column)
  }

  sqlCan(permission: Permission, column: string): SqlFragment {
    if (this.full) return { sql: '1', params: [] }
    const sqls: string[] = []
    const params: (string | number)[] = []
    for (const { rules } of this.parts) {
      const whens: string[] = []
      for (const [channel, set] of rules.exact) {
        whens.push(`WHEN ${column} = ? THEN ${set.has(permission) ? 1 : 0}`)
        params.push(channel)
      }
      for (const [base, set] of rules.subtrees) {
        // A range, never LIKE: `_` is a LIKE wildcard and a channel character. '/' + 1 = '0'.
        whens.push(
          `WHEN (${column} = ? OR (${column} > ? AND ${column} < ?)) THEN ${set.has(permission) ? 1 : 0}`,
        )
        params.push(base, `${base}/`, `${base}0`)
      }
      const star = rules.star?.has(permission) ? 1 : 0
      sqls.push(whens.length ? `(CASE ${whens.join(' ')} ELSE ${star} END) = 1` : `${star} = 1`)
    }
    return { sql: sqls.map((s) => `(${s})`).join(' AND '), params }
  }

  toJSON(): Can[] {
    return this.parts.map((p) => p.can)
  }
}

/** One Can, or several ANDed (a principal's, then x-board-can's). */
export function compileFrom(cans: Can[]): Access {
  return new Compiled(cans.map((can) => ({ can, rules: rulesOf(can) })))
}

/** react, label, sync imply read; manage implies everything. Throws HttpError 400 for bad patterns. */
export function compileCan(can: Can): Access {
  return compileFrom([can])
}

export const FULL: Access = compileCan('all')

/**
 * Parse `x-board-can`: `dev/=read,post;ci/=read`, `all`, `dev/=all`, or `x=` (none).
 * > 4000 chars or unparseable: HttpError(400, 'invalid_scope', <what to write>).
 */
export function parseCanHeader(header: string): Can {
  const bad = (why: string) =>
    new HttpError(
      400,
      'invalid_scope',
      `x-board-can: ${why}. Write patterns and permissions: dev/=read,post;ci/=read, or all`,
    )
  if (header.length > 4000) throw bad('longer than 4000 characters')
  const text = header.trim()
  if (text === '') throw bad('empty')
  if (text === 'all') return 'all'
  const out: Record<string, 'all' | Permission[]> = {}
  for (const raw of text.split(';')) {
    const entry = raw.trim()
    if (!entry) continue
    const eq = entry.indexOf('=')
    const pattern = eq === -1 ? '*' : entry.slice(0, eq).trim()
    const perms = (eq === -1 ? entry : entry.slice(eq + 1)).trim()
    if (!isPattern(pattern)) throw bad(`${JSON.stringify(pattern)} isn't a channel, a subtree, or *`)
    if (pattern in out) throw bad(`${pattern} appears twice`)
    if (perms === 'all') {
      out[pattern] = 'all'
      continue
    }
    const list = perms === '' ? [] : perms.split(',').map((p) => p.trim())
    for (const p of list) {
      if (!(PERMISSIONS as readonly string[]).includes(p))
        throw bad(`unknown permission ${JSON.stringify(p)}`)
    }
    out[pattern] = list as Permission[]
  }
  return out
}
