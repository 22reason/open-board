import { h, render, type VNode } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as app from '../../web/src/app'
import { route } from '../../web/src/router'
import { ChannelView, ThreadView } from '../../web/src/ui/Views'
import { flush, makeStore, msg } from './helpers'

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {}
  globalThis.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver
})

/** A store with `n` threads of mine in `channel`, open in the app, oldest first by id. */
function channelWith(channel: string, n: number) {
  const t = makeStore()
  const threads = Array.from({ length: n }, (_, i) => ({
    message: msg({ id: String(i + 1), channel, text: `thread ${i + 1}` }) as never,
    replies: 0,
    last: null,
  }))
  t.store.applyThreads(channel, { threads, older: null })
  act(() => {
    app.auth.value = 'in'
    app.store.value = t.store
    route.value = { view: 'channel', board: 'general', channel }
  })
  return t
}

const mounted: HTMLElement[] = []
afterEach(() => {
  for (const el of mounted.splice(0)) {
    act(() => render(null, el))
    el.remove()
  }
  act(() => {
    app.confirmDelete.value = null
    app.editing.value = null
    app.labeling.value = null
    app.reacting.value = null
  })
})

function mount(vnode: VNode<any>) {
  const el = document.createElement('div')
  document.body.append(el)
  mounted.push(el)
  act(() => render(vnode, el))
  return el
}

describe('channel view', () => {
  it('shows the delete prompt before d deletes the selected thread', () => {
    const { store } = channelWith('c1', 3)
    const el = mount(h(ChannelView, { channel: 'c1' }))
    act(() => app.actions.next())
    act(() => app.actions.remove())
    expect(el.textContent).toContain('Delete this message?')
    expect(store.outbox.value).toHaveLength(0)
    act(() => app.actions.remove())
    expect(store.outbox.value.map((e) => [e.op.kind, (e.op as { id: string }).id])).toEqual([['delete', '2']])
  })

  it('never deletes on d d when no prompt is on screen', () => {
    const { store } = channelWith('c2', 2)
    act(() => app.actions.remove())
    act(() => app.actions.remove())
    expect(store.outbox.value).toHaveLength(0)
  })

  it('opens the label, reaction and edit editors on the selected row', () => {
    channelWith('c3', 2)
    const el = mount(h(ChannelView, { channel: 'c3' }))
    act(() => app.actions.label())
    expect(el.querySelector('input[aria-label="Labels"]')).not.toBeNull()
    act(() => app.actions.react())
    expect(el.querySelector('input[aria-label="Emoji"]')).not.toBeNull()
    act(() => app.actions.edit())
    expect(el.querySelector('textarea[aria-label="Edit message"]')).not.toBeNull()
  })

  it('keeps the selection on the same thread when live activity reorders the list', () => {
    const { store } = channelWith('c4', 8)
    for (let i = 0; i < 3; i++) act(() => app.actions.next())
    const picked = app.selected.value!.id
    expect(picked).not.toBe('2')
    act(() => {
      store.onFrame({
        t: 'event',
        event: {
          cursor: '20',
          type: 'message.posted',
          createdAt: '',
          payload: {},
          message: msg({ id: '20', channel: 'c4', re: '2' }) as never,
        },
      })
    })
    expect(app.rows.value[0]!.root.id).toBe('2')
    expect(app.selected.value!.id).toBe(picked)
  })
})

describe('thread view', () => {
  it('keeps a half-typed reply when the pending root lands', async () => {
    const { store, net } = makeStore()
    const key = store.post({ channel: 't1', text: 'root' })
    act(() => {
      app.auth.value = 'in'
      app.store.value = store
      route.value = { view: 'thread', board: 'general', id: key }
    })
    const el = mount(h(ThreadView, { id: key }))
    const box = () => el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply"]')!
    act(() => {
      box().value = 'half typed'
      box().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      net.take().resolve({ message: msg({ id: '70', channel: 't1', text: 'root' }) })
      await flush()
    })
    expect(route.value).toMatchObject({ view: 'thread', id: '70' })
    expect(box().value).toBe('half typed')
  })
})

describe('fresh live start', () => {
  it('marks every cached list stale and reloads channels, actors and the open view', () => {
    const { store, net } = channelWith('f1', 1)
    store.applyThreads('f2', {
      threads: [{ message: msg({ id: '9', channel: 'f2' }) as never, replies: 0, last: null }],
    })
    net.calls.length = 0
    act(() => app.freshStart(store))
    expect([...store.lists.values()].every((l) => !l.loaded)).toBe(true)
    expect(net.calls.map((c) => c.path).sort()).toEqual(['/actors', '/channels', '/threads'])
  })
})
