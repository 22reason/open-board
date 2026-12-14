import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { boards, channelOf, dismissToast, live, loadBoardList, logout, overlay, store, toasts } from '../app'
import { display, helpRows } from '../keys'
import { rank, tree } from '../nav'
import { href, navigate, onLinkClick, type Route, route } from '../router'
import { focusOnMount } from './bits'

/** Close an overlay on a press outside it. A document listener: the scrim itself stays inert. */
function useCloseOutside() {
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if ((e.target as HTMLElement).classList?.contains('scrim')) overlay.value = null
    }
    document.addEventListener('mousedown', down)
    return () => document.removeEventListener('mousedown', down)
  }, [])
}

const mac = typeof navigator !== 'undefined' && /Mac|iP(hone|ad)/.test(navigator.platform)

export function Sidebar() {
  const s = store.value
  const r = route.value
  const active = channelOf.value
  const rows = useMemo(() => tree((s?.channels.value ?? []).map((c) => c.path)), [s?.channels.value])
  const me = s?.me.value
  return (
    <nav class="sidebar" aria-label="Channels">
      <button
        type="button"
        class="board-switch"
        onClick={() => {
          overlay.value = 'palette'
        }}
        title="Switch (⌘K)"
      >
        <span class="board-name">{r.board}</span>
        <kbd>{mac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <ul class="channels">
        {rows.map((row) => {
          const to: Route = { view: 'channel', board: r.board, channel: row.path }
          return (
            <li key={row.path} style={{ '--d': String(row.depth) }}>
              {row.channel ? (
                <a
                  href={href(to)}
                  class={row.path === active ? 'on' : ''}
                  aria-current={row.path === active ? 'page' : undefined}
                  onClick={(e) => onLinkClick(e, to)}
                >
                  <span class="hash">#</span>
                  {row.label}
                </a>
              ) : (
                <span class="group">{row.label}/</span>
              )}
            </li>
          )
        })}
      </ul>
      <footer class="side-foot">
        <span class={`dot ${live.value}`} title={`Live updates: ${live.value}`} />
        <span class="me">{me?.handle}</span>
        <span class="spacer" />
        <button
          type="button"
          class="ghost"
          onClick={() => {
            overlay.value = 'help'
          }}
          title="Shortcuts (?)"
        >
          ?
        </button>
        <button type="button" class="ghost" onClick={() => void logout()}>
          Sign out
        </button>
      </footer>
    </nav>
  )
}

interface Item {
  label: string
  hint: string
  to: Route
}

export function Palette() {
  const s = store.value
  const r = route.value
  const [q, setQ] = useState('')
  const [i, setI] = useState(0)
  const list = useRef<HTMLUListElement>(null)
  useCloseOutside()
  useEffect(() => {
    void loadBoardList()
  }, [])
  const items: Item[] = useMemo(() => {
    const chans = (s?.channels.value ?? []).map((c) => ({
      label: `#${c.path}`,
      hint: 'channel',
      to: { view: 'channel', board: r.board, channel: c.path } as Route,
    }))
    const bs = boards.value
      .filter((b) => b !== r.board)
      .map((b) => ({ label: b, hint: 'board', to: { view: 'board', board: b } as Route }))
    return [...chans, ...bs]
  }, [s?.channels.value, boards.value, r.board])
  const shown = rank(q.replace(/^#/, ''), items, (x) => x.label.replace(/^#/, '')).slice(0, 50)
  const go = (it: Item | undefined) => {
    if (!it) return
    overlay.value = null
    navigate(it.to)
  }
  useEffect(() => {
    list.current?.children[i]?.scrollIntoView({ block: 'nearest' })
  }, [i])
  return (
    <div class="scrim">
      <div class="palette" role="dialog" aria-label="Jump to">
        <input
          ref={focusOnMount}
          value={q}
          placeholder="Jump to a channel or board"
          aria-label="Jump to a channel or board"
          onInput={(e) => {
            setQ(e.currentTarget.value)
            setI(0)
          }}
          onKeyDown={(e) => {
            const down = e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')
            const up = e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')
            if (down || up) {
              e.preventDefault()
              const n = shown.length || 1
              setI((x) => (x + (down ? 1 : n - 1)) % n)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              go(shown[i])
            }
          }}
        />
        <ul ref={list}>
          {shown.map((it, k) => (
            <li
              key={`${it.hint}:${it.label}`}
              class={k === i ? 'on' : ''}
              onMouseMove={() => k !== i && setI(k)}
              onMouseDown={(e) => {
                e.preventDefault()
                go(it)
              }}
            >
              <span>{it.label}</span>
              <span class="dim">{it.hint}</span>
            </li>
          ))}
          {!shown.length && <li class="dim">Nothing matches</li>}
        </ul>
      </div>
    </div>
  )
}

export function Help() {
  useCloseOutside()
  return (
    <div class="scrim">
      <div class="help" role="dialog" aria-label="Keyboard shortcuts">
        <h2>Keyboard shortcuts</h2>
        {helpRows().map((g) => (
          <section key={g.group}>
            <h3>{g.group}</h3>
            <dl>
              {g.rows.map((b) => (
                <div class="help-row" key={b.action}>
                  <dt>
                    {b.keys.map((k, n) => (
                      <span key={k}>
                        {n > 0 && <span class="dim"> or </span>}
                        {display(k, mac).map((part) => (
                          <kbd key={part}>{part}</kbd>
                        ))}
                      </span>
                    ))}
                  </dt>
                  <dd>{b.label}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  )
}

export function Toasts() {
  const s = store.value
  const failed = s?.failures() ?? []
  s?.outbox.value
  const list = toasts.value
  if (!failed.length && !list.length) return null
  const what = { edit: 'Edit', delete: 'Delete', react: 'Reaction', label: 'Label', post: 'Post' }
  return (
    <div class="toasts" role="status" aria-live="polite">
      {failed.map((e) => (
        <div class="toast" key={e.op.key}>
          <span>
            {what[e.op.kind]} failed: {e.error}
          </span>
          <button type="button" onClick={() => s!.retry(e.op.key)}>
            Retry
          </button>
          <button type="button" onClick={() => s!.discard(e.op.key)}>
            Dismiss
          </button>
        </div>
      ))}
      {list.map((t) => (
        <div class="toast" key={t.id}>
          <span>{t.text}</span>
          <button type="button" onClick={() => dismissToast(t.id)}>
            Dismiss
          </button>
        </div>
      ))}
    </div>
  )
}
