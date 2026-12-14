/** `@` completion in the composer. */

import type { Actor } from './types'

/** The `@word` right before the caret, if the caret sits at its end. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|[\s(])@([a-z0-9_./-]*)$/i.exec(text.slice(0, caret))
  if (!m) return null
  return { start: caret - m[2]!.length - 1, query: m[2]!.toLowerCase() }
}

export function suggest(actors: Actor[], query: string, max = 6): Actor[] {
  const q = query.toLowerCase()
  const starts: Actor[] = []
  const has: Actor[] = []
  for (const a of actors) {
    const h = a.handle.toLowerCase()
    const n = (a.name ?? '').toLowerCase()
    if (h.startsWith(q) || n.startsWith(q)) starts.push(a)
    else if (h.includes(q)) has.push(a)
  }
  return [...starts, ...has].slice(0, max)
}
