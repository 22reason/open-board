/**
 * The little markdown the board reads: where code is, so mentions and handles inside it stay
 * text. Pure.
 */

/** [start, end) ranges of fenced code blocks and inline code spans. */
export function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = []
  // Fenced blocks: a line opening with ``` or ~~~ (up to 3 spaces in), to a closing fence of the
  // same character at least as long, or the end of the text.
  const lines = text.split('\n')
  let offset = 0
  let open: { char: string; len: number; start: number } | null = null
  for (const line of lines) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (open) {
      if (m && m[1]![0] === open.char && m[1]!.length >= open.len && line.trim() === m[1]) {
        ranges.push([open.start, offset + line.length])
        open = null
      }
    } else if (m && !(m[1]![0] === '`' && line.slice(m[0].length).includes('`'))) {
      open = { char: m[1]![0]!, len: m[1]!.length, start: offset }
    }
    offset += line.length + 1
  }
  if (open) ranges.push([open.start, text.length])
  // Inline spans: a run of backticks to the next run of the same length, outside fences.
  const inFence = (i: number) => ranges.some(([s, e]) => i >= s && i < e)
  const fences = ranges.length
  const re = /`+/g
  let m: RegExpExecArray | null = re.exec(text)
  while (m) {
    if (!inFence(m.index)) {
      const tick = m[0]
      let close = -1
      const scan = /`+/g
      scan.lastIndex = m.index + tick.length
      let n: RegExpExecArray | null = scan.exec(text)
      while (n) {
        if (
          n[0].length === tick.length &&
          !ranges.slice(0, fences).some(([s, e]) => n!.index >= s && n!.index < e)
        ) {
          close = n.index
          break
        }
        n = scan.exec(text)
      }
      if (close !== -1) {
        ranges.push([m.index, close + tick.length])
        re.lastIndex = close + tick.length
      }
    }
    m = re.exec(text)
  }
  return ranges
}

const outside = (ranges: [number, number][], i: number) => !ranges.some(([s, e]) => i >= s && i < e)

/** Mentions in text outside code: `@[actor-id]` targets, in order, each once. */
export function mentionTargets(text: string): string[] {
  const ranges = codeRanges(text)
  const out: string[] = []
  const re = /@\[([^\]\s]{1,300})\]/g
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (outside(ranges, m.index) && !out.includes(m[1]!)) out.push(m[1]!)
  }
  return out
}

const HANDLE =
  /(^|[^A-Za-z0-9_.@/\]-])@([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)?)/g

/** `@handle`s typed in text outside code: where each starts (at the `@`) and the handle. */
export function typedHandles(text: string): { index: number; handle: string }[] {
  const ranges = codeRanges(text)
  const out: { index: number; handle: string }[] = []
  HANDLE.lastIndex = 0
  for (let m = HANDLE.exec(text); m; m = HANDLE.exec(text)) {
    const at = m.index + m[1]!.length
    if (outside(ranges, at)) out.push({ index: at, handle: m[2]! })
  }
  return out
}
