/**
 * The key table. It drives both dispatch and the `?` overlay, so the help can't drift from
 * what the keys do.
 */

export interface Actions {
  palette(): void
  next(): void
  prev(): void
  open(): void
  back(): void
  compose(): void
  reply(): void
  edit(): void
  label(): void
  react(): void
  remove(): void
  filter(): void
  help(): void
}

export type ViewName = 'board' | 'channel' | 'thread'

export interface Binding {
  /** Normalized key names, see `keyName`. The first is the one the overlay shows first. */
  keys: string[]
  action: keyof Actions
  label: string
  group: 'Navigate' | 'Write' | 'Message' | 'General'
  /** Views it works in; all when absent. */
  views?: ViewName[]
  /** Also fires while typing in an input or textarea. */
  inInput?: boolean
  /** Also fires while an overlay (help, palette) is open. */
  inOverlay?: boolean
}

export const KEYS: Binding[] = [
  {
    keys: ['mod+k'],
    action: 'palette',
    label: 'Jump to a channel or board',
    group: 'Navigate',
    inInput: true,
    inOverlay: true,
  },
  { keys: ['j', 'ArrowDown'], action: 'next', label: 'Next thread or message', group: 'Navigate' },
  { keys: ['k', 'ArrowUp'], action: 'prev', label: 'Previous thread or message', group: 'Navigate' },
  { keys: ['Enter', 'o'], action: 'open', label: 'Open thread', group: 'Navigate', views: ['channel'] },
  {
    keys: ['Escape'],
    action: 'back',
    label: 'Back to the channel',
    group: 'Navigate',
    inInput: true,
    inOverlay: true,
  },
  {
    keys: ['/'],
    action: 'filter',
    label: 'Filter threads: text, label:k=v, by:handle',
    group: 'Navigate',
    views: ['channel'],
  },
  {
    keys: ['c'],
    action: 'compose',
    label: 'Compose a new thread',
    group: 'Write',
    views: ['channel', 'thread'],
  },
  { keys: ['r'], action: 'reply', label: 'Reply in the open thread', group: 'Write', views: ['thread'] },
  {
    keys: ['e'],
    action: 'edit',
    label: 'Edit your selected message',
    group: 'Message',
    views: ['channel', 'thread'],
  },
  {
    keys: ['l'],
    action: 'label',
    label: 'Label the selected message',
    group: 'Message',
    views: ['channel', 'thread'],
  },
  {
    keys: ['+'],
    action: 'react',
    label: 'React to the selected message',
    group: 'Message',
    views: ['channel', 'thread'],
  },
  {
    keys: ['d'],
    action: 'remove',
    label: 'Delete your selected message (press twice)',
    group: 'Message',
    views: ['channel', 'thread'],
  },
  { keys: ['?'], action: 'help', label: 'Shortcuts', group: 'General', inOverlay: true },
]

export interface KeyLike {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
}

/** `mod+k` for ⌘K and Ctrl-K; printable keys as typed (shift already applied: `?`, `+`). */
export function keyName(e: KeyLike): string | null {
  if (e.isComposing || e.altKey) return null
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key
  if (e.metaKey || e.ctrlKey) return k.length === 1 ? `mod+${k}` : null
  // Shift+Enter and friends belong to whatever has focus.
  if (e.shiftKey && k.length > 1) return null
  return k
}

export interface Ctx {
  view: ViewName
  typing: boolean
  overlay: boolean
}

export function lookup(e: KeyLike, ctx: Ctx, table: Binding[] = KEYS): Binding | undefined {
  const name = keyName(e)
  if (!name) return undefined
  return table.find(
    (b) =>
      b.keys.includes(name) &&
      (!b.views || b.views.includes(ctx.view)) &&
      (!ctx.typing || b.inInput) &&
      (!ctx.overlay || b.inOverlay),
  )
}

/** Runs the bound action. True when a binding handled it (the caller then prevents default). */
export function dispatch(e: KeyLike, ctx: Ctx, actions: Actions, table: Binding[] = KEYS): boolean {
  const b = lookup(e, ctx, table)
  if (!b) return false
  actions[b.action]()
  return true
}

const NAMES: Record<string, string> = { ArrowDown: '↓', ArrowUp: '↑', Enter: 'Enter', Escape: 'Esc' }

/** How the overlay prints a key: ⌘K on a Mac, Ctrl K elsewhere. */
export function display(key: string, mac: boolean): string[] {
  if (key.startsWith('mod+')) return [mac ? '⌘' : 'Ctrl', key.slice(4).toUpperCase()]
  return [NAMES[key] ?? key]
}

/** The overlay's rows, grouped in table order. */
export function helpRows(table: Binding[] = KEYS): { group: string; rows: Binding[] }[] {
  const out: { group: string; rows: Binding[] }[] = []
  for (const b of table) {
    const g = out.find((x) => x.group === b.group)
    if (g) g.rows.push(b)
    else out.push({ group: b.group, rows: [b] })
  }
  return out
}
