/**
 * The controller: session, the open board's store and live socket, UI state, and the actions
 * the key table calls. Components read these signals and call these functions.
 */

import { batch, computed, effect, signal } from '@preact/signals'
import { ApiError, DEFAULT_BOARD, listBoards, mountOf, session, transport } from './api'
import { isEmpty, matches, parseFilter, toQuery } from './filter'
import type { Actions, ViewName } from './keys'
import { Live, type LiveStatus } from './live'
import { setMentionContext } from './markdown'
import { navigate, type Route, route } from './router'
import { BoardStore, type View } from './store'
import type { Me } from './types'

export type Auth = 'unknown' | 'in' | 'out' | 'unready' | 'down'

export const auth = signal<Auth>('unknown')
export const authNote = signal<string>('')
export const live = signal<LiveStatus>('connecting')
export const store = signal<BoardStore | null>(null)
export const boards = signal<string[]>(knownBoards())

export const overlay = signal<null | 'palette' | 'help'>(null)
/** The selected thread (channel view) or message (thread view), by render key: live reordering can't move it. */
export const selKey = signal<string | null>(null)
let selHint = 0
export const filterOpen = signal(false)
export const filterText = signal('')
export const editing = signal<string | null>(null)
export const labeling = signal<string | null>(null)
export const reacting = signal<string | null>(null)
export const confirmDelete = signal<string | null>(null)
/** Bumped to ask a composer to take focus: 'thread' for the new-thread composer, 'reply' in a thread. */
export const focusReq = signal<{ target: 'thread' | 'reply'; n: number }>({ target: 'thread', n: 0 })
export const toasts = signal<{ id: number; text: string }[]>([])
/** Server-side filter answer for the current query, by root id; null while it hasn't answered. */
export const searchHits = signal<{ q: string; ids: string[] } | null>(null)

const stores = new Map<string, BoardStore>()
let socket: Live | null = null
let toastSeq = 0

export function toast(text: string) {
  const id = ++toastSeq
  toasts.value = [...toasts.value, { id, text }]
  setTimeout(() => dismissToast(id), 6000)
}

export const dismissToast = (id: number) => {
  toasts.value = toasts.value.filter((t) => t.id !== id)
}

function knownBoards(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem('ob:boards') ?? '[]')
    return Array.isArray(saved) && saved.length ? saved : [DEFAULT_BOARD]
  } catch {
    return [DEFAULT_BOARD]
  }
}

function rememberBoard(name: string) {
  if (boards.value.includes(name)) return
  boards.value = [...boards.value, name].sort()
  try {
    localStorage.setItem('ob:boards', JSON.stringify(boards.value))
  } catch {}
}

export const viewName = computed<ViewName>(() => route.value.view)

// ---- session ----------------------------------------------------------------------------------

export async function login(token: string): Promise<string | null> {
  try {
    await session.login(token.trim())
  } catch (e) {
    return e instanceof ApiError ? e.message : 'Could not reach the server'
  }
  stores.clear()
  await openBoard(route.value.board, true)
  return auth.value === 'in' ? null : authNote.value || 'Signed in, but the board refused the session'
}

export async function logout() {
  try {
    await session.logout()
  } catch {}
  socket?.stop()
  socket = null
  stores.clear()
  batch(() => {
    store.value = null
    auth.value = 'out'
  })
}

// ---- boards -----------------------------------------------------------------------------------

let opening: string | null = null

/** Make `name` the open board: its store (kept per board), its socket, its first reads. */
export async function openBoard(name: string, force = false) {
  if (!force && store.value?.board === name && auth.value === 'in') return
  opening = name
  socket?.stop()
  socket = null
  let s = stores.get(name)
  const fresh = !s
  if (!s) {
    s = new BoardStore(name, { api: transport(mountOf(name)) })
    stores.set(name, s)
  }
  let me: Me
  try {
    me = await s.loadMe()
  } catch (e) {
    if (opening !== name) return
    const err = e instanceof ApiError ? e : new ApiError(0, 'network', String(e))
    stores.delete(name)
    if (err.status === 401) {
      auth.value = 'out'
    } else if (err.status === 501) {
      authNote.value = err.message
      auth.value = 'unready'
    } else if (err.status === 404 || err.status === 403) {
      toast(`Board "${name}": ${err.message}`)
      if (name !== DEFAULT_BOARD) navigate({ view: 'board', board: DEFAULT_BOARD }, true)
      else {
        authNote.value = err.message
        auth.value = 'down'
      }
    } else {
      authNote.value = err.message
      auth.value = 'down'
    }
    return
  }
  if (opening !== name) return
  const st = s
  batch(() => {
    st.setMe(me)
    store.value = st
    auth.value = 'in'
  })
  rememberBoard(name)
  syncMentions(st)
  let started = false
  let readsDone = false
  const first = new Promise<void>((resolve) => {
    socket = new Live({
      mount: mountOf(name),
      cursor: () => st.cursor,
      onFrame: (f) => {
        st.onFrame(f)
        if (f.t === 'start') {
          if (!started) resolve()
          started = true
          st.pump(true)
        }
      },
      onStatus: (x) => {
        live.value = x
      },
      onFresh: () => {
        if (readsDone) freshStart(st)
      },
      probe: (cursor) => probeCursor(name, cursor),
      onRevoked: () => {
        toast('Your token was revoked')
        void logout()
      },
    })
    socket.start()
    // Never hold the first paint on the socket.
    setTimeout(resolve, fresh ? 600 : 0)
  })
  await first
  if (opening !== name) return
  readsDone = true
  void s.loadChannels().catch(report)
  void s.loadActors().then(() => syncMentions(st), report)
  void loadRoute(route.value, !fresh)
}

/**
 * The socket restarted at the head: anything posted in the gap is missing from every cached
 * list, not only the open one. Mark them all stale and reload what's on screen.
 */
export function freshStart(s: BoardStore) {
  s.invalidate()
  void s.loadChannels().catch(report)
  void s.loadActors().catch(report)
  void loadRoute(route.peek(), true)
}

/** Is the resume cursor what the board refuses? A plain read with it says, without waiting. */
async function probeCursor(board: string, cursor: string): Promise<'invalid' | 'ok' | 'unreachable'> {
  try {
    await transport(mountOf(board)).get('/events', { after: cursor, wait: 0 })
    return 'ok'
  } catch (e) {
    if (e instanceof ApiError && e.status === 400 && e.code === 'invalid_cursor') return 'invalid'
    return 'unreachable'
  }
}

function report(e: unknown) {
  if (e instanceof ApiError && e.status === 401) {
    auth.value = 'out'
    return
  }
  toast(e instanceof Error ? e.message : String(e))
}

function syncMentions(s: BoardStore) {
  const byHandle = new Map<string, string | null>()
  for (const a of s.actors.value) byHandle.set(a.handle, byHandle.has(a.handle) ? null : a.id)
  setMentionContext({
    handleOf: (id) => s.actorById.get(id)?.handle,
    idOfHandle: (h) => byHandle.get(h) ?? undefined,
    me: s.me.value?.actor,
  })
}

/** Load what a route shows. Cached data renders at once; this refreshes it underneath. */
export async function loadRoute(r: Route, refresh = false) {
  const s = store.value
  if (!s || s.board !== r.board) return
  try {
    if (r.view === 'channel') {
      if (refresh || !s.lists.get(r.channel)?.loaded) await s.loadThreads(r.channel)
    } else if (r.view === 'thread') {
      if (r.id.startsWith('key:') && !s.aliases.has(r.id)) return
      const root = await s.loadThread(s.aliases.get(r.id) ?? r.id)
      if (root !== r.id && !s.aliases.has(r.id)) navigate({ ...r, id: root, focus: r.id }, true)
    } else {
      await landOnChannel(s)
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 404 && r.view === 'thread') {
      toast(e.message)
      return
    }
    report(e)
  }
}

async function landOnChannel(s: BoardStore) {
  if (!s.channels.value.length) await s.loadChannels()
  const list = s.channels.value
  const pick = list.find((c) => c.path === 'general') ?? list[0]
  if (route.value.view !== 'board') return
  if (pick) navigate({ view: 'channel', board: s.board, channel: pick.path }, true)
  else navigate({ view: 'board', board: s.board }, true)
}

let lastActors: unknown = null
effect(() => {
  const s = store.value
  const a = s?.actors.value
  if (s && a !== lastActors) {
    lastActors = a
    syncMentions(s)
  }
})

// Route changes: open the board, load the view, reset per-view UI state.
const listSel = new Map<string, { key: string | null; hint: number }>()
let lastKey = ''
effect(() => {
  const r = route.value
  const key = r.view === 'channel' ? `c:${r.channel}` : r.view === 'thread' ? `t:${r.id}` : 'b'
  // A pending thread's URL turning into its server id is the same view: keep selection and popovers.
  const was = lastKey.startsWith('t:key:')
    ? `t:${store.peek()?.aliases.get(lastKey.slice(2)) ?? ''}`
    : lastKey
  if ((key === lastKey || key === was) && store.peek()?.board === r.board) {
    lastKey = key
    return
  }
  const prevKey = lastKey
  lastKey = key
  batch(() => {
    if (prevKey.startsWith('c:')) listSel.set(prevKey, { key: selKey.peek(), hint: selHint })
    const saved = r.view === 'channel' ? listSel.get(key) : undefined
    selKey.value = saved?.key ?? null
    selHint = saved?.hint ?? 0
    editing.value = null
    labeling.value = null
    reacting.value = null
    confirmDelete.value = null
    if (r.view !== 'channel') filterOpen.value = false
  })
  if (auth.peek() === 'in' && store.peek()?.board !== r.board) void openBoard(r.board)
  else if (auth.peek() === 'in') void loadRoute(r)
})

addEventListener('online', () => {
  store.peek()?.pump(true)
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') socket?.poke()
})
addEventListener('online', () => socket?.poke())

// ---- what's on screen -------------------------------------------------------------------------

export interface Row {
  root: View
  replies: number
  last: View | null
}

/** The open channel's threads, filtered. Local matches show while the server's answer is out. */
export const rows = computed<Row[]>(() => {
  const s = store.value
  const r = route.value
  if (!s || r.view !== 'channel') return []
  s.rev.value
  s.outbox.value
  const all = s.channelThreads(r.channel).map(({ root, summary }) => ({
    root,
    replies: summary.replies,
    last: summary.last ? (s.view(summary.last) ?? null) : null,
  }))
  const q = filterText.value
  const f = parseFilter(q)
  if (isEmpty(f)) return all
  const hits = searchHits.value
  if (hits && hits.q === `${r.channel}\n${q}`) {
    // The server takes one `by`; any others narrow here.
    const extra = f.by.slice(1).map((h) => ({ text: '', labels: [], by: [h] }))
    const found = hits.ids
      .map((id) => fromSummary(s, id))
      .filter((x): x is Row => !!x && extra.every((g) => matches(g, x.root, x.last)))
    return [...all.filter((x) => x.root.local && matches(f, x.root)), ...found]
  }
  return all.filter((x) => matches(f, x.root, x.last))
})

function fromSummary(s: BoardStore, id: string): Row | null {
  const root = s.view(id)
  const sum = s.summaries.get(id)
  if (!root || !sum) return null
  return { root, replies: sum.replies, last: sum.last ? (s.view(sum.last) ?? null) : null }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null
effect(() => {
  const q = filterText.value
  const r = route.value
  const s = store.value
  if (searchTimer) clearTimeout(searchTimer)
  if (!s || r.view !== 'channel') return
  const f = parseFilter(q)
  if (isEmpty(f)) {
    searchHits.value = null
    return
  }
  const key = `${r.channel}\n${q}`
  searchTimer = setTimeout(() => {
    s.search(toQuery(f, r.channel)).then(
      (ids) => {
        if (filterText.peek() === q) searchHits.value = { q: key, ids }
      },
      (e) => {
        if (e instanceof ApiError && e.status === 400) return // half-typed label:k= and the like
        report(e)
      },
    )
  }, 150)
})

/** The open thread's messages: root, replies, pending replies. */
export const threadMsgs = computed<View[]>(() => {
  const s = store.value
  const r = route.value
  if (!s || r.view !== 'thread') return []
  s.rev.value
  s.outbox.value
  return s.thread(r.id)
})

// A thread opened while its root was pending gets the server's id in the URL once it lands.
effect(() => {
  const r = route.value
  const s = store.value
  if (!s || r.view !== 'thread' || !r.id.startsWith('key:')) return
  s.rev.value
  const real = s.aliases.get(r.id)
  if (real) navigate({ ...r, id: real }, true)
})

const listKeys = computed(() => {
  const v = route.value.view
  if (v === 'channel') return rows.value.map((r) => r.root.key)
  if (v === 'thread') return threadMsgs.value.map((m) => m.key)
  return []
})

/** Index of the selection. When the selected item is gone, the same position. */
export const sel = computed(() => {
  const keys = listKeys.value
  const i = selKey.value ? keys.indexOf(selKey.value) : -1
  return i >= 0 ? i : Math.max(0, Math.min(selHint, keys.length - 1))
})

export function select(i: number) {
  const keys = listKeys.peek()
  selHint = Math.max(0, Math.min(i, keys.length - 1))
  selKey.value = keys[selHint] ?? null
}

// Pin the implicit first selection to its item once there is one.
effect(() => {
  const keys = listKeys.value
  if (!selKey.peek() && keys.length) selKey.value = keys[Math.min(selHint, keys.length - 1)] ?? null
})

/** The message e, l, + and d act on. */
export const selected = computed<View | undefined>(() => {
  const v = route.value.view
  if (v === 'channel') return rows.value[sel.value]?.root
  if (v === 'thread') return threadMsgs.value[sel.value]
  return undefined
})

export const channelOf = computed(() => {
  const r = route.value
  if (r.view === 'channel') return r.channel
  if (r.view === 'thread') return threadMsgs.value[0]?.channel ?? null
  return null
})

// ---- actions ----------------------------------------------------------------------------------

function count() {
  return route.value.view === 'channel' ? rows.value.length : threadMsgs.value.length
}

function mine(v: View | undefined): v is View {
  const s = store.value
  if (!v || !s) return false
  if (v.local) return false
  if (!s.isMine(v)) {
    toast('You can only change your own messages')
    return false
  }
  return true
}

function closePopovers() {
  editing.value = null
  labeling.value = null
  reacting.value = null
  confirmDelete.value = null
}

/** Focus now when the composer is on screen, so the next keystroke lands in it; else on mount. */
function focusComposer(target: 'thread' | 'reply') {
  const el = document.querySelector<HTMLTextAreaElement>(
    target === 'thread' ? '.new-thread textarea' : '.reply textarea',
  )
  if (el) el.focus()
  else focusReq.value = { target, n: focusReq.value.n + 1 }
}

export function openSelected() {
  const row = rows.value[sel.value]
  if (!row) return
  const r = route.value
  navigate({ view: 'thread', board: r.board, id: row.root.local ? row.root.key : row.root.id })
}

export const actions: Actions = {
  palette() {
    overlay.value = overlay.value === 'palette' ? null : 'palette'
  },
  next() {
    const n = count()
    if (!n) return
    confirmDelete.value = null
    select(Math.min(n - 1, sel.value + 1))
    if (route.value.view === 'channel' && sel.value >= n - 5) loadMore()
  },
  prev() {
    confirmDelete.value = null
    select(Math.max(0, sel.value - 1))
  },
  open: openSelected,
  back() {
    const active = document.activeElement as HTMLElement | null
    if (overlay.value) {
      overlay.value = null
      return
    }
    if (editing.value || labeling.value || reacting.value || confirmDelete.value) {
      closePopovers()
      return
    }
    if (active && active !== document.body && /^(INPUT|TEXTAREA)$/.test(active.tagName)) {
      active.blur()
      if (active.dataset.filter !== undefined && !filterText.value) filterOpen.value = false
      return
    }
    const r = route.value
    if (r.view === 'thread') {
      const ch = channelOf.value
      if (ch) navigate({ view: 'channel', board: r.board, channel: ch })
      return
    }
    if (r.view === 'channel' && (filterOpen.value || filterText.value)) {
      filterText.value = ''
      filterOpen.value = false
    }
  },
  compose() {
    const r = route.value
    if (r.view === 'thread') {
      const ch = channelOf.value
      if (ch) navigate({ view: 'channel', board: r.board, channel: ch })
    }
    focusComposer('thread')
  },
  reply() {
    focusComposer('reply')
  },
  edit() {
    const v = selected.value
    if (!mine(v) || v.deleted) return
    closePopovers()
    editing.value = v.id
  },
  label() {
    const v = selected.value
    // A pending post takes these too: they queue behind it.
    if (!v || v.deleted || v.pending === 'failed') return
    closePopovers()
    labeling.value = v.key
  },
  react() {
    const v = selected.value
    // A pending post takes these too: they queue behind it.
    if (!v || v.deleted || v.pending === 'failed') return
    closePopovers()
    reacting.value = v.key
  },
  remove() {
    const v = selected.value
    if (!mine(v) || v.deleted) return
    // The second d deletes only while the prompt is on screen.
    if (
      confirmDelete.value === v.id &&
      document.querySelector(`[data-confirm-delete="${CSS.escape(v.id)}"]`)
    ) {
      confirmDelete.value = null
      store.value!.remove(v.id)
      return
    }
    closePopovers()
    confirmDelete.value = v.id
  },
  filter() {
    const input = document.querySelector<HTMLInputElement>('[data-filter]')
    if (input) input.focus()
    else filterOpen.value = true // mounts focused
  },
  help() {
    overlay.value = overlay.value === 'help' ? null : 'help'
  },
}

let loadingMore = false
export function loadMore() {
  const s = store.value
  const r = route.value
  if (!s || r.view !== 'channel' || loadingMore || !s.lists.get(r.channel)?.older) return
  loadingMore = true
  s.loadThreads(r.channel, true)
    .catch(report)
    .finally(() => {
      loadingMore = false
    })
}

/** Prefetch the selected thread so opening it is instant. */
let prefetchTimer: ReturnType<typeof setTimeout> | null = null
effect(() => {
  const row = rows.value[sel.value]
  const s = store.peek()
  if (prefetchTimer) clearTimeout(prefetchTimer)
  if (!row || !s || row.root.local || s.threads.get(row.root.id)?.loaded) return
  const id = row.root.id
  prefetchTimer = setTimeout(() => void s.loadThread(id).catch(() => {}), 120)
})

export async function loadBoardList() {
  try {
    const list = await listBoards()
    for (const b of list) rememberBoard(b)
  } catch {
    // 403 for non-admins: the boards they've opened are all they get
  }
}
