/** The `l` prompt's syntax. */

const KEY = /^[a-z0-9][a-z0-9_.-]{0,63}$/

/** `k=v` sets, `-k` or `k=` unsets. Answers an error string for anything the board would refuse. */
export function parseLabels(input: string): { set: Record<string, string>; unset: string[] } | string {
  const set: Record<string, string> = {}
  const unset: string[] = []
  for (const tok of input.trim().split(/\s+/)) {
    if (!tok) continue
    const neg = tok.startsWith('-')
    const body = neg ? tok.slice(1) : tok
    const eq = body.indexOf('=')
    const key = eq < 0 ? body : body.slice(0, eq)
    const value = eq < 0 ? '' : body.slice(eq + 1)
    if (!KEY.test(key)) return `"${key}" isn't a label key: lowercase letters, digits, _ . -`
    if (key.startsWith('board.')) return 'Keys under board. belong to the board'
    if (neg) unset.push(key)
    else if (eq < 0) return `Give ${key} a value: ${key}=…`
    else if (value === '') unset.push(key)
    else set[key] = value
  }
  if (!unset.length && !Object.keys(set).length) return 'Type key=value, or -key to remove one'
  return { set, unset }
}
