import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { mentionAt, suggest } from '../mentions'
import type { Actor } from '../types'

const drafts = new Map<string, string>()

function autosize(el: HTMLTextAreaElement) {
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 320)}px`
}

export interface ComposerProps {
  draftKey: string
  placeholder: string
  actors: Actor[]
  onSend(text: string): void
  /** Changes when the user asks this composer for focus (c, r). */
  focusSignal?: number
  /** Edit mode: start with this text, and Esc cancels. */
  initial?: string
  onCancel?(): void
  autoFocus?: boolean
  submitLabel?: string
}

export function Composer(p: ComposerProps) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState(() => p.initial ?? drafts.get(p.draftKey) ?? '')
  const [menu, setMenu] = useState<{ start: number; items: Actor[]; i: number } | null>(null)

  useEffect(() => {
    if (p.initial === undefined) setText(drafts.get(p.draftKey) ?? '')
    setMenu(null)
  }, [p.draftKey])

  useLayoutEffect(() => {
    if (ref.current) autosize(ref.current)
  }, [text])

  // Layout effects run at commit, before the next keystroke: `c` then fast typing loses nothing.
  useLayoutEffect(() => {
    if (p.focusSignal && ref.current) ref.current.focus()
  }, [p.focusSignal])

  useLayoutEffect(() => {
    if (p.autoFocus && ref.current) {
      const el = ref.current
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    }
  }, [])

  const update = (v: string, caret: number) => {
    setText(v)
    if (p.initial === undefined) {
      if (v) drafts.set(p.draftKey, v)
      else drafts.delete(p.draftKey)
    }
    const m = mentionAt(v, caret)
    const items = m ? suggest(p.actors, m.query) : []
    setMenu(m && items.length ? { start: m.start, items, i: 0 } : null)
  }

  const pick = (a: Actor) => {
    const el = ref.current
    if (!el || !menu) return
    const caret = el.selectionStart
    const v = `${text.slice(0, menu.start)}@${a.handle} ${text.slice(caret)}`
    const at = menu.start + a.handle.length + 2
    update(v, at)
    setMenu(null)
    requestAnimationFrame(() => el.setSelectionRange(at, at))
  }

  const send = () => {
    const v = text.trim()
    if (!v) return
    p.onSend(v)
    if (p.initial === undefined) {
      drafts.delete(p.draftKey)
      setText('')
    }
    setMenu(null)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return
    if (menu) {
      if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
        e.preventDefault()
        setMenu({ ...menu, i: (menu.i + 1) % menu.items.length })
        return
      }
      if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
        e.preventDefault()
        setMenu({ ...menu, i: (menu.i - 1 + menu.items.length) % menu.items.length })
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pick(menu.items[menu.i]!)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setMenu(null)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      send()
      return
    }
    if (e.key === 'Escape' && p.onCancel) {
      e.preventDefault()
      e.stopPropagation()
      p.onCancel()
    }
  }

  return (
    <div class="composer">
      <textarea
        ref={ref}
        rows={1}
        value={text}
        placeholder={p.placeholder}
        aria-label={p.placeholder}
        onInput={(e) => update(e.currentTarget.value, e.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        onBlur={() => setTimeout(() => setMenu(null), 100)}
      />
      {menu && (
        <ul class="menu mentions">
          {menu.items.map((a, i) => (
            <li
              key={a.id}
              class={i === menu.i ? 'on' : ''}
              onMouseDown={(e) => {
                e.preventDefault()
                pick(a)
              }}
            >
              <span class="handle">@{a.handle}</span>
              {a.name && a.name !== a.handle && <span class="dim"> {a.name}</span>}
            </li>
          ))}
        </ul>
      )}
      <div class="composer-hint">
        {p.onCancel ? (
          <>
            <kbd>Enter</kbd> save · <kbd>Esc</kbd> cancel
          </>
        ) : (
          <>
            <kbd>Enter</kbd> {p.submitLabel ?? 'send'} · <kbd>Shift</kbd>+<kbd>Enter</kbd> newline
          </>
        )}
      </div>
    </div>
  )
}
