/**
 * `pattern` in schemas registered through POST /_ob/schemas, and the hints a refused block gets.
 * Pure; no I/O.
 *
 * Vercel's checkDefinition refuses `pattern`, and its checkValue would run one with
 * `new RegExp(p, 'u')`, which backtracks in workerd with no fallback (`^(a+)+$` takes about
 * 100 ms on 24 characters). So registration takes the patterns out, checks each here and hands
 * the rest to checkDefinition. A block's value goes through `checkerFor`: checkValue's walk with
 * every pattern run by re2js, a port of RE2, whose time is linear in the text whatever the
 * pattern. A pattern has to compile as ECMAScript with the u flag, which is what JSON Schema says
 * `pattern` is, and in RE2, which has no lookarounds or backreferences.
 */

import { checkValue } from '@vercel/board/schemas'
import { RE2JS } from 're2js'

export const PATTERN_MAX = 1024
export const NODES_MAX = 512

export interface FoundPattern {
  /** Where it sits, as checkDefinition names places: /properties/ask/not */
  at: string
  source: string
}

const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf'])
const SCHEMA_ONE = new Set(['items', 'additionalProperties', 'not'])
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * The definition without its `pattern` keywords, and where each was. Only keywords in a
 * subschema count: a property named "pattern" or a "pattern" key inside `enum` data stays.
 */
export function takePatterns(schema: Record<string, unknown>): {
  rest: Record<string, unknown>
  patterns: FoundPattern[]
} {
  const patterns: FoundPattern[] = []
  const sub = (node: unknown, at: string): unknown => {
    if (!isObject(node)) return node
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(node)) {
      if (key === 'pattern') {
        patterns.push({ at, source: child as string })
        if (typeof child === 'string') continue
        // Not a string: leave it for checkDefinition to refuse in its own words.
        out[key] = child
      } else if (key === 'properties' && isObject(child)) {
        out[key] = Object.fromEntries(
          Object.entries(child).map(([name, s]) => [name, sub(s, `${at}/properties/${name}`)]),
        )
      } else if (key === 'items' && Array.isArray(child)) {
        out[key] = child.map((s, i) => sub(s, `${at}/items/${i}`))
      } else if (SCHEMA_ONE.has(key)) {
        out[key] = sub(child, `${at}/${key}`)
      } else if (SCHEMA_LISTS.has(key) && Array.isArray(child)) {
        out[key] = child.map((s, i) => sub(s, `${at}/${key}/${i}`))
      } else {
        out[key] = child
      }
    }
    return out
  }
  const rest = sub(schema, '') as Record<string, unknown>
  return { rest, patterns }
}

/**
 * Nodes as checkDefinition counts them: every value it visits, `enum` and `const` data
 * included. Run on the whole definition, so each pattern counts as one node.
 */
export function countNodes(schema: unknown): number {
  const data = (v: unknown): number =>
    1 + (typeof v === 'object' && v !== null ? Object.values(v).reduce<number>((n, c) => n + data(c), 0) : 0)
  const visit = (v: unknown, properties: boolean): number => {
    if (typeof v !== 'object' || v === null) return 1
    if (Array.isArray(v)) return 1 + v.reduce<number>((n, c) => n + visit(c, false), 0)
    let n = 1
    for (const [key, child] of Object.entries(v)) {
      if (properties) n += visit(child, false)
      else if (key === 'enum' || key === 'const') n += data(child)
      else n += visit(child, key === 'properties')
    }
    return n
  }
  return visit(schema, false)
}

/**
 * Why `p` can't be registered, or null. `at` names its place in the definition. What compiles goes
 * into `compiled`, one program per alternative, so costProblem doesn't compile it again.
 */
export function patternProblem(p: FoundPattern, compiled?: Map<string, RE2JS>): string | null {
  const where = `"pattern"${p.at ? ` at ${p.at}` : ''}`
  if (typeof p.source !== 'string') return `${where} takes a string`
  if (p.source.length > PATTERN_MAX)
    return `${where} is ${p.source.length} characters; a pattern is at most ${PATTERN_MAX}`
  try {
    new RegExp(p.source, 'u')
  } catch (error) {
    return `${where}: ${said(error)}`
  }
  const divergent = classSyntaxProblem(p.source)
  if (divergent) return `${where}: ${divergent}`
  const folds = foldCost(p.source)
  if (folds > FOLD_MAX) return foldProblem(where)
  if (classCost(p.source) > CLASS_MAX) return classProblem(where)
  try {
    for (const part of alternatives(p.source)) {
      const re = compiled?.get(part) ?? compile(part)
      compiled?.set(part, re)
    }
  } catch (error) {
    return `${where}: patterns run in RE2, which has no lookarounds or backreferences and repeats at most 1,000 times: ${said(error)}`
  }
  return null
}

const said = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * What a pattern costs, bounded at registration so no value a poster sends can stall a write.
 *
 * RE2's time is linear in the text, times up to the size of the pattern's program when its DFA
 * can't cache: on a crafted text `x.{0,1000}y` builds a new DFA state at every character, falls
 * back to the NFA, and takes about 300 ms on 10,000 characters in workerd. So registration builds
 * each pattern's whole DFA with re2js's own `step`, the way a check runs it: from the start of the
 * text, unanchored, stopping at a match. A DFA over DFA_STATES_MAX states or re2js's 8 MiB DFA
 * cache is refused. What passes never leaves the DFA (literals go to RE2's substring search first;
 * `compile` turns its one-pass matcher off): a character costs one table lookup once the
 * transition it takes is built.
 *
 * Building transitions is what a cold check pays, once per compiled pattern: again after the
 * Durable Object wakes from hibernation. `explore` prices each transition by the NFA states it
 * scans plus the closures `step` takes (n log n for the sort), which it counts by wrapping the
 * scratch DFA's `closure`, and each state by the transition table `step` allocates for it. A
 * cold check builds at most what registration does, so one cap bounds both.
 *
 * Both are writes that must fit a Worker's 10 ms of CPU (on the free plan a write over it fails
 * with 1102), so per schema, between its patterns: DFA_WORK_MAX build steps (2 to 15 ns each in
 * workerd); COMPILE_MAX of program weight, which a first check compiles (about 20 ns a unit);
 * FOLD_MAX of runes the parser case-folds one at a time (about 20 ns each); and CLASS_MAX of \p
 * ranges it sorts (up to about 200 ns each). Warm, a check is one lookup per character per
 * program, a literal's included, and checkerFor runs a source on a string once, so SOURCES_MAX
 * distinct programs bound it.
 */
export const DFA_STATES_MAX = 10_000
export const DFA_WORK_MAX = 400_000
export const COMPILE_MAX = 50_000
export const FOLD_MAX = 50_000
export const CLASS_MAX = 10_000
export const SOURCES_MAX = 16

interface DfaState {
  nfaStates: number[]
  isMatch: boolean
  /** Empty-width flags the state needs, shifted left 16, and the ones it holds. */
  flag: number
}

/** What patterns.ts uses of re2js 2.10's compiled RE2: its program and its lazy DFA. */
interface Compiled {
  /** A literal: matched by searching for it, no automaton. */
  prefixComplete: boolean
  /** An anchored program with one way through, which re2js runs before its DFA. */
  onepass: unknown
  /** Literals the text must hold, which re2js searches for before its DFA. */
  prefilter: unknown
  prog: { start: number; inst: { runes: ArrayLike<number> }[] }
  dfa: {
    classBounds: Int32Array
    numClasses: number
    runeClass(rune: number): number
    makeState(pcs: number[], flag: number, ids: number[]): DfaState | null
    step(state: DfaState, cls: number, rune: number, anchor: number): DfaState | null
    closure(pcs: number[], flag: number): { pcs: number[]; needflags: number }
  }
}

const BEGIN_TEXT_AND_LINE = 4 | 1
const UNANCHORED = 0
const END_TEXT = -1
const MAX_RUNE = 0x10ffff
/** Runes where `step` changes state flags inside one class: \n, and word characters' edges. */
const FLAG_EDGES = [10, 11, 48, 58, 65, 91, 95, 96, 97, 123]

/**
 * The DFA's size: states, the steps to build it all, and its widest state (NFA states in one DFA
 * state), or why it's too big. `budget` is what's left of the schema's DFA_WORK_MAX.
 */
export function explore(
  re: RE2JS,
  budget: number,
): { states: number; work: number; width: number } | { problem: 'states' | 'memory' | 'work' } {
  const compiled = internals(re)
  const dfa = compiled.dfa
  // A literal is found by searching for it, before the DFA and at a fixed cost per character.
  if (compiled.prefixComplete) return { states: 0, work: 0, width: 0 }
  // One rune per stretch that every instruction and flag treats alike, and the text's end.
  const edges = [...new Set([0, ...dfa.classBounds, ...FLAG_EDGES])].filter((r) => r <= MAX_RUNE)
  const runes: [cls: number, rune: number][] = edges.map((r) => [dfa.runeClass(r), r])
  runes.push([dfa.numClasses, END_TEXT])
  const start = dfa.makeState([compiled.prog.start], BEGIN_TEXT_AND_LINE, [])
  if (start === null) return { problem: 'memory' }
  // `step` and `makeState` close over NFA states, sorted, once or more per step: count each.
  let closed = 0
  const closure = dfa.closure
  dfa.closure = (pcs, flag) => {
    const out = closure.call(dfa, pcs, flag)
    const n = out.pcs.length
    closed += n * (1 + Math.log2(n + 1))
    return out
  }
  try {
    return walk(dfa, start, runes, budget, () => {
      const n = closed
      closed = 0
      return n
    })
  } finally {
    delete (dfa as { closure?: unknown }).closure
  }
}

function walk(
  dfa: Compiled['dfa'],
  start: DfaState,
  runes: [cls: number, rune: number][],
  budget: number,
  closed: () => number,
): { states: number; work: number; width: number } | { problem: 'states' | 'memory' | 'work' } {
  const seen = new Set([start])
  const queue = [start]
  let work = 0
  let width = 0
  while (queue.length > 0) {
    const state = queue.pop()!
    width = Math.max(width, state.nfaStates.length)
    // A check stops at the first match: nothing after one is ever built.
    if (state.isMatch && state !== start) continue
    // The first step from a state fills a table with a slot per rune class.
    work += dfa.numClasses + 1
    for (const [cls, rune] of runes) {
      closed()
      const next = dfa.step(state, cls, rune, UNANCHORED)
      if (next === null) return { problem: 'memory' }
      // Scanning the state's NFA states, and the closures `step` took.
      work += state.nfaStates.length + 1 + Math.ceil(closed())
      if (work > budget) return { problem: 'work' }
      if (rune === END_TEXT || seen.has(next)) continue
      seen.add(next)
      if (seen.size > DFA_STATES_MAX) return { problem: 'states' }
      queue.push(next)
    }
  }
  return { states: seen.size, work, width }
}

/** re2js's compiled RE2 behind `re`, or a loud failure if 2.10's layout moved. */
function internals(re: RE2JS): Compiled {
  const compiled = (re as unknown as { re2Input?: Compiled }).re2Input
  const dfa = compiled?.dfa
  if (
    typeof dfa?.step !== 'function' ||
    typeof dfa.makeState !== 'function' ||
    !Array.isArray(compiled?.prog?.inst) ||
    !('onepass' in compiled)
  ) {
    throw new Error("re2js's DFA isn't where patterns.ts looks for it: check the re2js version")
  }
  return compiled
}

/**
 * `source`'s top-level alternatives, each run as its own program. A pattern matches a string when
 * some part of the string matches it, which for A|B is when A or B does, so the parts answer as
 * the whole does; but their automata add, where the whole's multiply. VAGUE-style rules, many
 * unanchored phrases in one alternation, build hundreds of states as one program and tens as
 * parts. A bare flag group like `(?i)`, which would carry across `|`, isn't ECMAScript, so
 * patternProblem has refused it before this runs.
 */
export function alternatives(source: string): string[] {
  const chars = [...source]
  const parts: string[] = []
  let depth = 0
  let inClass = false
  let start = 0
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (ch === '\\') i++
    else if (inClass) inClass = ch !== ']'
    else if (ch === '[') inClass = true
    else if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === '|' && depth === 0) {
      parts.push(chars.slice(start, i).join(''))
      start = i + 1
    }
  }
  parts.push(chars.slice(start).join(''))
  return [...new Set(parts)]
}

/** Whether `re` is a literal, found by searching for it with no automaton. */
export const isLiteral = (re: RE2JS) => internals(re).prefixComplete

/**
 * RE2JS.compile with re2js's one-pass matcher and prefilter off, so every check but a literal's
 * is the DFA `explore` sizes. The one-pass matcher walks every instruction on its path for each
 * character (480 nested groups: 80 ms a write); the DFA caches that walk. The prefilter runs up
 * to 32 Aho-Corasick searches over the text, in JS, before the DFA: 12 chains of literal
 * alternations took 20 ms a warm write, and 1 ms without it.
 */
export function compile(source: string): RE2JS {
  const re = RE2JS.compile(source)
  const input = internals(re)
  input.onepass = null
  input.prefilter = null
  return re
}

/** The compiled program's size, ranges in its character classes included: what compiling costs. */
export function weight(re: RE2JS): number {
  return internals(re).prog.inst.reduce((n, inst) => n + 1 + inst.runes.length, 0)
}

/**
 * Bracket syntax ECMAScript and RE2 read differently, so the two would match differently and
 * foldCost would read the class where ECMAScript does: `[]` is an empty class to one and opens a
 * class holding `]` to the other, and RE2 reads `[:alpha:]` inside a class as a POSIX class.
 */
function classSyntaxProblem(source: string): string | null {
  const chars = [...source]
  let inClass = false
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (ch === '\\') i++
    else if (!inClass && ch === '[') {
      inClass = true
      if (chars[i + 1] === '^') i++
      if (chars[i + 1] === ']')
        return 'ECMAScript reads `[]` or `[^]` as a class that matches nothing or anything, and RE2 as one holding `]`: write `\\]` for a `]`'
    } else if (inClass && ch === '[' && chars[i + 1] === ':') {
      return 'RE2 reads `[:` inside a class as a POSIX class like `[:alpha:]`, and ECMAScript as characters: write `\\[` for a `[`'
    } else if (inClass && ch === ']') inClass = false
  }
  return null
}

const FOLD_LO = 65
const FOLD_HI = 125_251
const ESCAPED: Record<string, number> = { t: 9, n: 10, v: 11, f: 12, r: 13, '0': 0 }

/**
 * Runes re2js's parser case-folds one at a time for `source`: a bracket range under (?i), like
 * [B-\u{1E900}], loops over every rune it spans between 65 and 125,251 unless it spans them all
 * (450 ms for 199 such ranges, which compile to a few). Class escapes and \p fold from tables.
 * When any group in the pattern turns `i` on, every range counts: an upper bound.
 */
export function foldCost(source: string): number {
  if (!/\(\?[a-zA-Z]*i/.test(source)) return 0
  const chars = [...source]
  let cost = 0
  let inClass = false
  let prev: number | null = null
  let range = false
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!
    if (!inClass) {
      if (ch === '\\') i++
      else if (ch === '[') {
        inClass = true
        prev = null
        range = false
        if (chars[i + 1] === '^') i++
      }
      continue
    }
    // An atom: one rune, or null for a class escape such as \d or \p{L}.
    let atom: number | null
    if (ch === ']') {
      inClass = false
      continue
    } else if (ch === '-' && prev !== null && !range && chars[i + 1] !== ']') {
      range = true
      continue
    } else if (ch === '\\') {
      const e = chars[++i] ?? ''
      if (e === 'x') {
        atom = Number.parseInt(chars.slice(i + 1, i + 3).join(''), 16)
        i += 2
      } else if (e === 'c') atom = (chars[++i]?.codePointAt(0) ?? 0) % 32
      else if (e in ESCAPED) atom = ESCAPED[e]!
      else if (e === 'p' || e === 'P') {
        if (chars[i + 1] === '{') while (i < chars.length && chars[i] !== '}') i++
        else i++
        atom = null
      } else if ('dDwWsS'.includes(e)) atom = null
      else atom = e.codePointAt(0) ?? null
    } else atom = ch.codePointAt(0)!
    if (range && prev !== null && atom !== null) {
      const lo = Math.min(prev, atom)
      const hi = Math.max(prev, atom)
      if (!(lo <= FOLD_LO && hi >= FOLD_HI) && hi >= FOLD_LO && lo <= FOLD_HI) {
        cost += Math.min(hi, FOLD_HI) - Math.max(lo, FOLD_LO) + 1
      }
      prev = null
    } else prev = atom
    range = false
  }
  return cost
}

/**
 * Class ranges re2js's parser appends for `source`'s `\p{..}` and `\P{..}` escapes. Where they
 * merge, inside a class or an alternation, it sorts every copy before merging them back to one
 * class, which weight() then sees once: [\p{L}×199] weighs about 1,375 and takes 18 to 29 ms
 * to compile in workerd. Each escape counts its table's ranges (684 for \p{L}), twice when any
 * group turns `i` on, wherever it sits: an upper bound.
 */
export function classCost(source: string): number {
  const fold = /\(\?[a-zA-Z]*i/.test(source) ? 2 : 1
  const chars = [...source]
  let cost = 0
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== '\\') continue
    const next = chars[i + 1]
    if ((next === 'p' || next === 'P') && chars[i + 2] === '{') {
      const end = chars.indexOf('}', i + 3)
      if (end === -1) break
      cost += fold * tableRanges(chars.slice(i + 3, end).join(''))
      i = end
    } else i++
  }
  return cost
}

const tables = new Map<string, number>()
function tableRanges(name: string): number {
  let n = tables.get(name)
  if (n === undefined) {
    try {
      const prog = internals(RE2JS.compile(`[\\p{${name}}]`)).prog
      n = prog.inst.reduce((sum, inst) => sum + inst.runes.length, 0) / 2
    } catch {
      // A name RE2 doesn't know: compiling the pattern refuses it.
      n = 0
    }
    tables.set(name, n)
  }
  return n
}

const classProblem = (where: string) =>
  `${where}: a schema's patterns parse at most ${CLASS_MAX.toLocaleString('en-US')} class ranges of \\p{..} escapes between them, which RE2 sorts where classes merge, and these take more: use fewer \\p{..}, or one class holding each once`

const foldProblem = (where: string) =>
  `${where}: a schema's patterns case-fold at most ${FOLD_MAX.toLocaleString('en-US')} characters of bracket ranges under (?i) between them, which RE2 does one at a time, and these take more: narrow the ranges or drop (?i)`

/**
 * Why the schema's patterns, each already through patternProblem, cost too much to run, or null.
 * Each distinct source is counted once, as checkerFor compiles it once.
 */
export function costProblem(patterns: FoundPattern[], compiled = new Map<string, RE2JS>()): string | null {
  let work = 0
  let weights = 0
  let folds = 0
  let classes = 0
  const done = new Set<string>()
  const programs = new Set<string>()
  let count = 0
  const most = (n: number) => n.toLocaleString('en-US')
  const fix = 'use fewer or smaller patterns, and maxLength for lengths'
  for (const p of patterns) {
    if (done.has(p.source)) continue
    done.add(p.source)
    const where = `"pattern"${p.at ? ` at ${p.at}` : ''}`
    folds += foldCost(p.source)
    if (folds > FOLD_MAX) return foldProblem(where)
    classes += classCost(p.source)
    if (classes > CLASS_MAX) return classProblem(where)
    for (const part of alternatives(p.source)) {
      if (programs.has(part)) continue
      programs.add(part)
      const re = compiled.get(part) ?? compile(part)
      if (++count > SOURCES_MAX) {
        return `${where}: a schema has at most ${SOURCES_MAX} different patterns, counting each top-level alternative of A|B as its own, since a check runs each on every string it meets; reuse one, or check more in a single pattern`
      }
      weights += weight(re)
      if (weights > COMPILE_MAX) {
        return `${where}: a schema's patterns compile to at most ${most(COMPILE_MAX)} instructions and class ranges between them, and these take more: ${fix}`
      }
      const size = explore(re, DFA_WORK_MAX - work)
      if ('problem' in size) {
        if (size.problem === 'work') {
          return `${where}: a schema's patterns take at most ${most(DFA_WORK_MAX)} steps to build their automata, which registration does in full and a first check in part, inside a write's 10 ms of CPU; these take more: ${fix}. Each top-level alternative of A|B builds its own, so an alternation of unanchored phrases costs least written flat, not inside one group`
        }
        return `${where}: its automaton has more than ${most(DFA_STATES_MAX)} states${size.problem === 'memory' ? ' or 8 MiB' : ''}, so RE2 can't run it at a fixed cost per character. A bounded repeat after something that can start anywhere does that, like x.{0,100}y: anchor it, or repeat less`
      }
      work += size.work
    }
  }
  return null
}

/** checkValue's answer for one (sub)schema and value. */
export type Check = (schema: unknown, value: unknown) => string | null

/**
 * checkValue for `schema`, with each pattern run by RE2, compiled the first time a value meets
 * it and kept with the checker. A definition without patterns gets checkValue itself.
 */
export function checkerFor(schema: unknown): Check {
  if (!isObject(schema) || !takePatterns(schema).patterns.some((p) => typeof p.source === 'string')) {
    return checkValue as Check
  }
  const compiled = new Map<string, RE2JS>()
  const parts = new Map<string, string[]>()
  // Each source's verdict per string, so a pattern repeated across nodes, or re-run by hintFor's
  // branches, scans a string once. Cleared past MEMO_CHARS characters or MEMO_ENTRIES entries,
  // which bounds what a checker holds for its Durable Object's lifetime.
  const verdicts = new Map<string, Map<string, boolean>>()
  let held = 0
  let entries = 0
  const matches = (source: string, text: string) => {
    let seen = verdicts.get(source)
    const known = seen?.get(text)
    if (known !== undefined) return known
    let split = parts.get(source)
    if (!split) {
      split = alternatives(source)
      parts.set(source, split)
    }
    const verdict = split.some((part) => {
      let re = compiled.get(part)
      if (!re) {
        re = compile(part)
        compiled.set(part, re)
      }
      return re.test(text)
    })
    if (held + text.length > MEMO_CHARS || entries >= MEMO_ENTRIES) {
      verdicts.clear()
      held = 0
      entries = 0
      seen = undefined
    }
    if (!seen) {
      seen = new Map()
      verdicts.set(source, seen)
    }
    seen.set(text, verdict)
    held += text.length
    entries++
    return verdict
  }
  return (node, value) => problemIn(node, value, '', matches)
}

const MEMO_CHARS = 65_536
const MEMO_ENTRIES = 4_096

/** What checkValue checks on a node itself, before it walks: all but `pattern`, which RE2 runs. */
const LEAF = [
  'type',
  'const',
  'enum',
  'minLength',
  'maxLength',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
]

/**
 * @vercel/board's problemIn (src/contract/data-values.ts, Apache-2.0), with `pattern` run by
 * `matches`. The checks on the node itself stay checkValue's, on a copy without `pattern`, so a
 * value fails on the same thing, in the same words, as it would there.
 */
function problemIn(
  schema: unknown,
  value: unknown,
  at: string,
  matches: (source: string, text: string) => boolean,
): string | null {
  const it = at || 'it'
  if (schema === true) return null
  if (schema === false) return `${it} isn't allowed`
  if (!isObject(schema)) return null
  const within = (key: string | number) =>
    typeof key === 'number' ? `${at}[${key}]` : at ? `${at}.${key}` : key
  const leaf: Record<string, unknown> = {}
  for (const key of LEAF) if (Object.hasOwn(schema, key)) leaf[key] = schema[key]
  const own = checkValue(leaf as never, value as never)
  if (own !== null) return own.startsWith('it ') ? `${it}${own.slice(2)}` : own
  if (typeof value === 'string' && typeof schema.pattern === 'string' && !matches(schema.pattern, value)) {
    return `${it} must match ${schema.pattern}`
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    const places = Array.isArray(schema.items) ? schema.items : null
    for (let i = 0; i < (places ? Math.min(places.length, value.length) : value.length); i++) {
      const problem = problemIn(places ? places[i] : schema.items, value[i], within(i), matches)
      if (problem !== null) return problem
    }
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {}
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (typeof name === 'string' && !Object.hasOwn(value, name)) return `${within(name)} is missing`
      }
    }
    for (const [name, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) {
        const problem = problemIn(properties[name], child, within(name), matches)
        if (problem !== null) return problem
      } else if (schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) return `${within(name)} isn't one of its fields`
        const problem = problemIn(schema.additionalProperties, child, within(name), matches)
        if (problem !== null) return problem
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const one of schema.allOf) {
      const problem = problemIn(one, value, at, matches)
      if (problem !== null) return problem
    }
  }
  for (const keyword of ['anyOf', 'oneOf'] as const) {
    const options = schema[keyword]
    if (!Array.isArray(options)) continue
    const problems = options.map((one) => problemIn(one, value, at, matches))
    const matched = problems.filter((p) => p === null).length
    if (matched === 0) {
      return problems.length === 1
        ? problems[0]!
        : `${it} matches none of the ${problems.length} it can be: ${[...new Set(problems)].slice(0, 4).join('; ')}`
    }
    if (keyword === 'oneOf' && matched > 1) {
      return `${it} matches ${matched} of the ${problems.length} it can be, and must match one`
    }
  }
  if (schema.not !== undefined && problemIn(schema.not, value, at, matches) === null) {
    return `${it} matches what it must not`
  }
  return null
}

/** A checkValue problem's field: its text up to the verb, '' for the value itself ("it"). */
export function problemPath(problem: string): string {
  const verbs = [' must ', ' is missing', " isn't allowed", " isn't one of its fields", ' matches ']
  let cut = -1
  for (const v of verbs) {
    const at = problem.indexOf(v)
    if (at > 0 && (cut === -1 || at < cut)) cut = at
  }
  if (cut === -1) return ''
  const path = problem.slice(0, cut)
  return path === 'it' ? '' : path
}

/** `steps[0].do` as the steps it takes: ['steps', 0, 'do']. */
function segments(path: string): (string | number)[] {
  const out: (string | number)[] = []
  for (const m of path.matchAll(/\[(\d+)\]|\.?([^.[\]]+)/g)) {
    out.push(m[1] !== undefined ? Number(m[1]) : m[2]!)
  }
  return out
}

/**
 * The `description` of the deepest subschema on `path` that has one: how to fix a refused value.
 * Walks `properties`, `additionalProperties` and `items`. Where the walk stops, an `allOf`,
 * `anyOf` or `oneOf` branch the value fails on its own, with a description, says it better than
 * the node does. Changes no verdict.
 */
export function hintFor(
  schema: unknown,
  value: unknown,
  path: string,
  check: Check = checkValue as Check,
): string | null {
  // explain asks about the same branch and value at each level it passes: answer each once.
  const answers = new Map<unknown, Map<unknown, string | null>>()
  const once: Check = (node, v) => {
    let byValue = answers.get(node)
    if (!byValue) {
      byValue = new Map()
      answers.set(node, byValue)
    }
    if (!byValue.has(v)) byValue.set(v, check(node, v))
    return byValue.get(v)!
  }
  return explain(schema, value, segments(path), 0, once)
}

function explain(
  schema: unknown,
  value: unknown,
  path: (string | number)[],
  depth: number,
  check: Check,
): string | null {
  if (!isObject(schema) || depth > 32) return null
  const own = typeof schema.description === 'string' ? schema.description : null
  const branches = (['allOf', 'anyOf', 'oneOf'] as const).flatMap((k) =>
    Array.isArray(schema[k]) ? (schema[k] as unknown[]) : [],
  )
  const failing = () => branches.filter((b) => check(b, value) !== null)
  if (path.length === 0) {
    for (const b of failing()) {
      const hint = explain(b, value, path, depth + 1, check)
      if (hint) return hint
    }
    return own
  }
  const [step, ...rest] = path
  let child: unknown
  if (typeof step === 'number' && Array.isArray(value)) child = schema.items
  else if (typeof step === 'string') {
    const props = isObject(schema.properties) ? schema.properties : {}
    child = Object.hasOwn(props, step) ? props[step] : schema.additionalProperties
  }
  const next =
    typeof step === 'number'
      ? Array.isArray(value)
        ? value[step]
        : undefined
      : isObject(value)
        ? value[step!]
        : undefined
  const deeper = explain(child, next, rest, depth + 1, check)
  if (deeper) return deeper
  for (const b of failing()) {
    const hint = explain(b, value, path, depth + 1, check)
    if (hint) return hint
  }
  return own
}
