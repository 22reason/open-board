/**
 * The thread filter: free text plus `label:k=v` (or `label:k`, `label:k=a|b`) and `by:handle`.
 * It maps onto GET /threads' own filters, and also runs locally on loaded threads so results
 * show while the server answers.
 */

import type { Msg } from './types'

export interface Filter {
  text: string
  labels: string[]
  by: string[]
}

export function parseFilter(q: string): Filter {
  const f: Filter = { text: '', labels: [], by: [] }
  const words: string[] = []
  for (const tok of q.trim().split(/\s+/)) {
    if (!tok) continue
    if (tok.startsWith('label:') && tok.length > 6) f.labels.push(tok.slice(6))
    else if (tok.startsWith('by:') && tok.length > 3) f.by.push(tok.slice(3).replace(/^@/, ''))
    else words.push(tok)
  }
  f.text = words.join(' ').slice(0, 200)
  return f
}

export const isEmpty = (f: Filter) => !f.text && !f.labels.length && !f.by.length

export function toQuery(f: Filter, channel: string): Record<string, string | string[] | undefined> {
  return {
    channel,
    text: f.text || undefined,
    label: f.labels.length ? f.labels : undefined,
    // The protocol takes one `by`; extra ones narrow locally.
    by: f.by[0],
  }
}

function labelMatches(spec: string, labels: Record<string, string>): boolean {
  const eq = spec.indexOf('=')
  if (eq < 0) return spec in labels
  const key = spec.slice(0, eq)
  const v = labels[key]
  return (
    v !== undefined &&
    spec
      .slice(eq + 1)
      .split('|')
      .includes(v)
  )
}

/** Local approximation: the root or its latest reply carries the match. */
export function matches(f: Filter, root: Msg, last?: Msg | null): boolean {
  if (!f.labels.every((l) => labelMatches(l, root.labels) || (last ? labelMatches(l, last.labels) : false)))
    return false
  const msgs = last ? [root, last] : [root]
  if (f.by.length && !f.by.every((h) => msgs.some((m) => m.author.handle === h || m.by?.actor === h)))
    return false
  if (f.text) {
    const t = f.text.toLowerCase()
    if (!msgs.some((m) => m.text.toLowerCase().includes(t))) return false
  }
  return true
}
