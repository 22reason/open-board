import { useEffect, useRef } from 'preact/hooks'
import {
  channelOf,
  filterOpen,
  filterText,
  focusReq,
  loadMore,
  type Row,
  rows,
  sel,
  select,
  store,
  threadMsgs,
} from '../app'
import { snippet } from '../markdown'
import { href, onLinkClick, route } from '../router'
import { Avatar, focusOnMount, Labels, TaskBadge, Time, Who } from './bits'
import { Composer } from './Composer'
import { Message, RowPopovers } from './Message'

export function ChannelView({ channel }: { channel: string }) {
  const s = store.value!
  const r = route.value
  const list = rows.value
  const meta = s.lists.get(channel)
  s.rev.value
  const sentinel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = sentinel.current
    if (!el) return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && loadMore(), {
      rootMargin: '400px',
    })
    io.observe(el)
    return () => io.disconnect()
  }, [channel])

  return (
    <section class="pane">
      <header class="pane-head">
        <h1>
          <span class="hash">#</span>
          {channel}
        </h1>
        {filterOpen.value || filterText.value ? (
          <input
            class="filter"
            data-filter
            ref={focusOnMount}
            value={filterText.value}
            placeholder="Filter: text  label:k=v  by:handle"
            aria-label="Filter threads"
            onInput={(e) => {
              filterText.value = e.currentTarget.value
              select(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === 'ArrowDown') {
                e.preventDefault()
                e.currentTarget.blur()
              }
            }}
          />
        ) : (
          <button
            type="button"
            class="ghost"
            onClick={() => {
              filterOpen.value = true
            }}
          >
            Filter <kbd>/</kbd>
          </button>
        )}
      </header>
      <div class="new-thread">
        <Composer
          draftKey={`new:${r.board}:${channel}`}
          placeholder={`New thread in #${channel}`}
          actors={s.actors.value}
          focusSignal={focusReq.value.target === 'thread' ? focusReq.value.n : 0}
          submitLabel="post"
          onSend={(text) => {
            s.post({ channel, text })
            select(0)
          }}
        />
      </div>
      <div class="scroll" role="listbox" aria-label={`Threads in ${channel}`}>
        {list.map((row, i) => (
          <ThreadRow key={row.root.key} row={row} index={i} selected={i === sel.value} />
        ))}
        {!list.length && (
          <div class="empty">
            {!meta?.loaded
              ? ''
              : filterText.value
                ? 'No threads match.'
                : 'No threads yet. Press c to start one.'}
          </div>
        )}
        <div ref={sentinel} class="sentinel" />
      </div>
    </section>
  )
}

function ThreadRow({ row, index, selected }: { row: Row; index: number; selected: boolean }) {
  const ref = useRef<HTMLAnchorElement>(null)
  const r = route.value
  const { root, last, replies } = row
  const to = { view: 'thread' as const, board: r.board, id: root.local ? root.key : root.id }
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  return (
    <div class="row-wrap">
      <a
        ref={ref}
        href={href(to)}
        class={`row${selected ? ' sel' : ''}${root.pending ? ` ${root.pending}` : ''}`}
        role="option"
        aria-selected={selected}
        data-id={root.id}
        data-key={root.key}
        onMouseDown={() => select(index)}
        onClick={(e) => onLinkClick(e, to)}
        tabIndex={-1}
      >
        <Avatar author={root.author} size={24} />
        <div class="row-main">
          <div class="row-head">
            <Who author={root.author} />
            <Time iso={root.createdAt} />
            {root.pending === 'sending' && <span class="state">sending</span>}
            {root.pending === 'failed' && <span class="state err">not sent</span>}
            <span class="spacer" />
            <TaskBadge task={root.task} />
            <Labels labels={root.labels} />
            {replies > 0 && (
              <span class="count" title={`${replies} ${replies === 1 ? 'reply' : 'replies'}`}>
                {replies}
              </span>
            )}
          </div>
          <div class="row-text">
            {root.deleted ? <span class="dim">Message deleted</span> : snippet(root.text)}
          </div>
          {last && (
            <div class="row-last">
              <span class="handle">{last.author.handle}</span>{' '}
              {last.deleted ? 'deleted' : snippet(last.text, 140)}
              <span class="dim"> · </span>
              <Time iso={last.createdAt} />
            </div>
          )}
        </div>
      </a>
      {selected && <RowPopovers v={root} />}
    </div>
  )
}

export function ThreadView({ id }: { id: string }) {
  const s = store.value!
  const r = route.value
  const msgs = threadMsgs.value
  const ch = channelOf.value
  const end = useRef<HTMLDivElement>(null)
  const root = msgs[0]

  useEffect(() => {
    if (r.view === 'thread' && r.focus) {
      const i = msgs.findIndex((m) => m.id === r.focus || m.key === r.focus)
      if (i >= 0) select(i)
    }
  }, [id, msgs.length > 0])

  if (!root) {
    return (
      <section class="pane">
        <div class="empty">{s.threads.get(id)?.loaded === false ? 'Thread not found.' : ''}</div>
      </section>
    )
  }

  return (
    <section class="pane">
      <header class="pane-head">
        {ch && (
          <a
            class="back"
            href={href({ view: 'channel', board: r.board, channel: ch })}
            onClick={(e) => onLinkClick(e, { view: 'channel', board: r.board, channel: ch })}
            title="Back (Esc)"
          >
            <span class="hash">#</span>
            {ch}
          </a>
        )}
        <h1 class="thread-title">{root.deleted ? 'Deleted message' : snippet(root.text, 120)}</h1>
      </header>
      <div class="scroll thread">
        {msgs.map((m, i) => (
          <Message key={m.key} v={m} selected={i === sel.value} onSelect={() => select(i)} />
        ))}
        <div ref={end} />
      </div>
      <div class="reply">
        <Composer
          draftKey={`reply:${r.board}:${root.key}`}
          placeholder="Reply"
          actors={s.actors.value}
          focusSignal={focusReq.value.target === 'reply' ? focusReq.value.n : 0}
          submitLabel="reply"
          onSend={(text) => {
            s.post({ re: root.local ? root.key : root.id, text })
            requestAnimationFrame(() => end.current?.scrollIntoView({ block: 'end' }))
          }}
        />
      </div>
    </section>
  )
}
