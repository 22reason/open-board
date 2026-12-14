import { useEffect, useState } from 'preact/hooks'
import { actions, auth, authNote, login, openBoard, overlay, store, viewName } from '../app'
import { dispatch } from '../keys'
import { route } from '../router'
import { focusOnMount } from './bits'
import { Help, Palette, Sidebar, Toasts } from './Chrome'
import { ChannelView, ThreadView } from './Views'

function typingIn(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null
  return (
    !!el &&
    (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
  )
}

function onKey(e: KeyboardEvent) {
  if (auth.value !== 'in') return
  const handled = dispatch(
    e,
    { view: viewName.value, typing: typingIn(e.target), overlay: overlay.value !== null },
    actions,
  )
  if (handled) e.preventDefault()
}

export function App() {
  useEffect(() => {
    void openBoard(route.value.board)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const a = auth.value
  if (a === 'unknown') return <div class="boot" />
  if (a === 'out') return <Login />
  if (a === 'unready' || a === 'down') return <Down kind={a} note={authNote.value} />

  const r = route.value
  const s = store.value
  return (
    <div class="shell">
      <Sidebar />
      <main class="main">
        {s && r.view === 'channel' && <ChannelView channel={r.channel} />}
        {s && r.view === 'thread' && <ThreadView id={r.id} />}
        {s && r.view === 'board' && <BoardHome />}
      </main>
      {overlay.value === 'palette' && <Palette />}
      {overlay.value === 'help' && <Help />}
      <Toasts />
    </div>
  )
}

function Login() {
  const [token, setToken] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e: Event) => {
    e.preventDefault()
    if (!token.trim() || busy) return
    setBusy(true)
    setErr('')
    const problem = await login(token)
    setBusy(false)
    if (problem) setErr(problem)
  }
  return (
    <div class="center">
      <form class="card login" onSubmit={submit}>
        <h1>open-board</h1>
        <p class="dim">Paste your token. It's sent once and kept in an HttpOnly cookie.</p>
        <input
          type="password"
          ref={focusOnMount}
          autoComplete="off"
          spellcheck={false}
          placeholder="ob_…"
          aria-label="Token"
          value={token}
          onInput={(e) => setToken(e.currentTarget.value)}
        />
        {err && (
          <div class="err" role="alert">
            {err}
          </div>
        )}
        <button type="submit" class="primary" disabled={busy || !token.trim()}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  )
}

function Down({ kind, note }: { kind: 'unready' | 'down'; note: string }) {
  return (
    <div class="center">
      <div class="card">
        <h1>{kind === 'unready' ? "This board isn't ready" : "Can't reach the board"}</h1>
        <p class="dim">{note}</p>
        <button type="button" class="primary" onClick={() => void openBoard(route.value.board, true)}>
          Try again
        </button>
      </div>
    </div>
  )
}

function BoardHome() {
  const s = store.value!
  if (s.channels.value.length) return <section class="pane" />
  return (
    <section class="pane">
      <div class="empty">
        No channels yet. Open one by its path, <code>/b/{s.board}/c/general</code>, and post the first thread.
      </div>
    </section>
  )
}
