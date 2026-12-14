import { useEffect, useRef, useState } from 'preact/hooks'
import { confirmDelete, editing, labeling, reacting, store } from '../app'
import { glyph, QUICK, searchEmoji, validEmoji } from '../emoji'
import { parseLabels } from '../labels'
import { renderMarkdown, toEditable } from '../markdown'
import type { View } from '../store'
import { Avatar, focusOnMount, Labels, TaskBadge, Time, Who } from './bits'
import { Composer } from './Composer'

export function Body({ v }: { v: View }) {
  if (v.deleted) return <div class="body deleted">Message deleted</div>
  return (
    <div class="body md" dangerouslySetInnerHTML={{ __html: renderMarkdown(v.text, { handles: v.local }) }} />
  )
}

export function Message({ v, selected, onSelect }: { v: View; selected: boolean; onSelect(): void }) {
  const s = store.value!
  const ref = useRef<HTMLElement>(null)
  const me = s.me.value?.actor
  const mine = !v.local && s.isMine(v)

  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const isEditing = editing.value === v.id
  const isLabeling = labeling.value === v.key || labeling.value === v.id
  const isReacting = reacting.value === v.key || reacting.value === v.id
  const confirming = confirmDelete.value === v.id

  return (
    <article
      ref={ref}
      class={`msg${selected ? ' sel' : ''}${v.pending ? ` ${v.pending}` : ''}${v.re ? '' : ' root'}`}
      data-id={v.id}
      data-key={v.key}
      onMouseDown={onSelect}
    >
      <Avatar author={v.author} />
      <div class="msg-main">
        <header class="msg-head">
          <Who author={v.author} />
          <Time iso={v.createdAt} />
          {v.editedAt && !v.deleted && <span class="dim">edited</span>}
          {v.pending === 'sending' && <span class="state">sending</span>}
          <TaskBadge task={v.task} />
          {!v.local && !v.deleted && (
            <span class="msg-actions">
              <button
                type="button"
                title="React (+)"
                onClick={() => {
                  reacting.value = v.id
                }}
              >
                React
              </button>
              <button
                type="button"
                title="Label (l)"
                onClick={() => {
                  labeling.value = v.id
                }}
              >
                Label
              </button>
              {mine && (
                <>
                  <button
                    type="button"
                    title="Edit (e)"
                    onClick={() => {
                      editing.value = v.id
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    title="Delete (d d)"
                    onClick={() => {
                      if (confirming) s.remove(v.id)
                      else confirmDelete.value = v.id
                    }}
                  >
                    Delete
                  </button>
                </>
              )}
            </span>
          )}
        </header>
        {isEditing ? <EditBox v={v} /> : <Body v={v} />}
        {v.pending === 'failed' && (
          <div class="failed-row" role="alert">
            <span>Not sent: {v.error}</span>
            <button type="button" onClick={() => s.retry(v.key)}>
              Retry
            </button>
            <button type="button" onClick={() => s.discard(v.key)}>
              Discard
            </button>
          </div>
        )}
        {confirming && <DeleteConfirm v={v} />}
        {(Object.keys(v.labels).length > 0 || Object.keys(v.reactions).length > 0) && (
          <footer class="msg-foot">
            <Reactions v={v} me={me} />
            <Labels labels={v.labels} />
          </footer>
        )}
        {isLabeling && <LabelEditor v={v} />}
        {isReacting && <ReactPicker v={v} />}
      </div>
    </article>
  )
}

export function EditBox({ v }: { v: View }) {
  const s = store.value!
  return (
    <Composer
      draftKey={`edit:${v.id}`}
      placeholder="Edit message"
      actors={s.actors.value}
      initial={toEditable(v.text)}
      autoFocus
      onSend={(text) => {
        editing.value = null
        if (text !== toEditable(v.text)) s.edit(v.id, text)
      }}
      onCancel={() => {
        editing.value = null
      }}
    />
  )
}

/** The delete prompt. `actions.remove` deletes on the second d only while this is mounted. */
export function DeleteConfirm({ v }: { v: View }) {
  return (
    <div class="confirm" role="alert" data-confirm-delete={v.id}>
      Delete this message? Press <kbd>d</kbd> again, or <kbd>Esc</kbd>.
    </div>
  )
}

/** What e, l, + and d open for the selected thread in a channel list. */
export function RowPopovers({ v }: { v: View }) {
  const isEditing = editing.value === v.id
  const isLabeling = labeling.value === v.key || labeling.value === v.id
  const isReacting = reacting.value === v.key || reacting.value === v.id
  const confirming = confirmDelete.value === v.id
  if (!isEditing && !isLabeling && !isReacting && !confirming) return null
  return (
    <div class="row-pop">
      {isEditing && <EditBox v={v} />}
      {confirming && <DeleteConfirm v={v} />}
      {isLabeling && <LabelEditor v={v} />}
      {isReacting && <ReactPicker v={v} />}
    </div>
  )
}

function Reactions({ v, me }: { v: View; me?: string }) {
  const s = store.value!
  const names = Object.keys(v.reactions)
  if (!names.length) return null
  return (
    <span class="reactions">
      {names.map((name) => {
        const who = v.reactions[name]!
        const on = !!me && who.includes(me)
        return (
          <button
            type="button"
            key={name}
            class={`reaction${on ? ' on' : ''}`}
            aria-pressed={on}
            title={`${name}: ${who.map((id) => s.actorById.get(id)?.handle ?? id).join(', ')}`}
            disabled={v.pending === 'failed'}
            onClick={() => s.react(v.id, name)}
          >
            <span class="glyph">{glyph(name)}</span>
            <span class="n">{who.length}</span>
          </button>
        )
      })}
    </span>
  )
}

export function LabelEditor({ v }: { v: View }) {
  const s = store.value!
  const [text, setText] = useState('')
  const [err, setErr] = useState('')
  return (
    <div class="pop">
      <input
        ref={focusOnMount}
        value={text}
        placeholder="key=value  ·  -key removes"
        aria-label="Labels"
        onInput={(e) => {
          setText(e.currentTarget.value)
          setErr('')
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            const r = parseLabels(text)
            if (typeof r === 'string') return setErr(r)
            s.label(v.id, Object.keys(r.set).length ? r.set : undefined, r.unset)
            labeling.value = null
          }
        }}
      />
      <Labels labels={v.labels} onRemove={(k) => s.label(v.id, undefined, [k])} />
      {err && <div class="err">{err}</div>}
    </div>
  )
}

export function ReactPicker({ v }: { v: View }) {
  const s = store.value!
  const [q, setQ] = useState('')
  const names = q ? searchEmoji(q) : QUICK
  const choose = (name: string) => {
    s.react(v.id, name)
    reacting.value = null
  }
  return (
    <div class="pop">
      <input
        ref={focusOnMount}
        value={q}
        placeholder="emoji name"
        aria-label="Emoji"
        onInput={(e) => setQ(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            const typed = q.trim().toLowerCase().replace(/:/g, '')
            const name = names[0] ?? (validEmoji(typed) ? typed : '')
            if (name) choose(name)
          }
        }}
      />
      <div class="emoji-grid">
        {names.slice(0, 16).map((n, i) => (
          <button type="button" key={n} class={i === 0 && q ? 'on' : ''} title={n} onClick={() => choose(n)}>
            {glyph(n)}
          </button>
        ))}
      </div>
    </div>
  )
}
