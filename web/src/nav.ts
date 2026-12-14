/** Sidebar tree and palette matching: pure, so tests cover them without a DOM. */

export interface TreeRow {
  path: string
  label: string
  depth: number
  /** False for a prefix no channel has (`www` when only `www/production` exists): a heading. */
  channel: boolean
}

/** Channels grouped by path prefix, each prefix once, parents before children. */
export function tree(paths: string[]): TreeRow[] {
  const set = new Set(paths)
  const out: TreeRow[] = []
  const seen = new Set<string>()
  for (const p of [...set].sort()) {
    const segs = p.split('/')
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join('/')
      if (seen.has(prefix)) continue
      seen.add(prefix)
      out.push({ path: prefix, label: segs[i - 1]!, depth: i - 1, channel: set.has(prefix) })
    }
  }
  return out
}

/** Subsequence match: lower is better, null when `q` isn't in `s` in order. Prefix and segment starts win. */
export function score(q: string, s: string): number | null {
  if (!q) return 0
  const a = q.toLowerCase()
  const b = s.toLowerCase()
  const at = b.indexOf(a)
  if (at === 0) return 0
  if (at > 0) return /[/\-_ ]/.test(b[at - 1]!) ? 1 : 2 + at / 100
  let i = 0
  let gaps = 0
  let last = -1
  for (let j = 0; j < b.length && i < a.length; j++) {
    if (b[j] === a[i]) {
      if (last >= 0) gaps += j - last - 1
      last = j
      i++
    }
  }
  return i === a.length ? 10 + gaps : null
}

export function rank<T>(q: string, items: T[], text: (t: T) => string): T[] {
  const scored: { t: T; s: number; i: number }[] = []
  items.forEach((t, i) => {
    const s = score(q, text(t))
    if (s !== null) scored.push({ t, s, i })
  })
  return scored.sort((x, y) => x.s - y.s || x.i - y.i).map((x) => x.t)
}
