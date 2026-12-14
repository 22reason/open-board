/**
 * A watcher's `tail`: what you'd type after `vb tail`. A channel (or `prefix/`) and the shared
 * filters `--re`, `--by`, `--mentions <handle>`, `--source`, `--label` (repeatable), `--text`, and
 * `--all`. Split as a shell would, parsed as the CLI's strict flag parser does, then checked by
 * the same `parseFilter` GET /events uses, so a tail and a feed query agree on every value.
 *
 * @vercel/board keeps its parser private, so this is a small copy of its rules:
 *   - `--after` and any other flag: "--after isn't a filter"
 *   - `--mentions` alone, or `--mentions me`: a watcher has no "me"
 *   - more than one positional: one channel only
 * Errors are plain Errors with the CLI's wording; the caller prefixes `watch <id>: `.
 */

import { HttpError } from '../protocol/wire'
import { type Filter, parseFilter } from './filters'

export interface Tail {
  filter: Filter
  /** `--all`: bookkeeping events (task.renewed) too. */
  all: boolean
}

const FLAGS: Record<string, 'string' | 'multiple' | 'boolean'> = {
  re: 'string',
  by: 'string',
  mentions: 'string',
  label: 'multiple',
  source: 'string',
  text: 'string',
  all: 'boolean',
}

/** Splits like a shell: whitespace separates, quotes group, `\` escapes. */
export function words(expression: string): string[] {
  const out: string[] = []
  let word: string | null = null
  let quote: string | null = null
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i]!
    if (quote) {
      if (char === quote) quote = null
      else if (char === '\\' && quote === '"' && i + 1 < expression.length) word += expression[++i]!
      else word += char
    } else if (/\s/.test(char)) {
      if (word !== null) out.push(word)
      word = null
    } else if (char === '"' || char === "'") {
      quote = char
      word ??= ''
    } else if (char === '\\' && i + 1 < expression.length) {
      word = (word ?? '') + expression[++i]!
    } else {
      word = (word ?? '') + char
    }
  }
  if (quote) throw new Error(`unterminated ${quote}`)
  if (word !== null) out.push(word)
  return out
}

/** `--mentions` takes the next word only when it's a handle (`@ada`), an email, or `me`. */
const mentionValue = (word: string | undefined) =>
  word !== undefined && !word.startsWith('-') && (word === 'me' || word.includes('@'))

export function parseTail(expression: string): Tail {
  const args = words(expression)
  const values: Record<string, string | string[] | true> = {}
  const positionals: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = arg.startsWith('--') ? arg.slice(2, eq === -1 ? undefined : eq) : null
    const kind = name !== null && Object.hasOwn(FLAGS, name) ? FLAGS[name]! : null
    if (!kind || name === null)
      throw new Error(`${name !== null ? `--${name}` : arg.slice(0, 2)} isn't a filter`)
    if (kind === 'boolean') {
      if (eq !== -1) throw new Error(`--${name} takes no value`)
      values[name] = true
      continue
    }
    let value: string
    if (eq !== -1) {
      value = arg.slice(eq + 1)
    } else if (name === 'mentions') {
      if (!mentionValue(args[i + 1])) throw new Error('a watcher has no "me": use --mentions @handle')
      value = args[++i]!
    } else {
      const next = args[i + 1]
      if (next === undefined || (next.length > 1 && next.startsWith('-'))) {
        throw new Error(`--${name} needs a value`)
      }
      value = next
      i++
    }
    if (kind === 'multiple') values[name] = [...((values[name] as string[] | undefined) ?? []), value]
    else values[name] = value
  }
  if (positionals.length > 1) throw new Error(`expected one channel, got: ${positionals.join(' ')}`)
  if (values.mentions === 'me' || values.mentions === '@me') {
    throw new Error('a watcher has no "me": use --mentions @handle')
  }

  const q = new URLSearchParams()
  if (positionals[0] !== undefined) q.set('channel', positionals[0])
  if (typeof values.re === 'string') q.set('re', values.re.replace(/^#/, ''))
  if (typeof values.by === 'string') q.set('by', values.by)
  if (typeof values.mentions === 'string') q.set('mentions', values.mentions)
  for (const label of (values.label as string[] | undefined) ?? []) q.append('label', label)
  if (typeof values.source === 'string') q.set('from', values.source)
  if (typeof values.text === 'string') q.set('text', values.text)
  try {
    return { filter: parseFilter(q), all: values.all === true }
  } catch (error) {
    if (error instanceof HttpError) throw new Error(error.message.replace(/^from:/, '--source:'))
    throw error
  }
}
