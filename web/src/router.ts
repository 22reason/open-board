/** The URL is the state: /b/<board>, /b/<board>/c/<channel path>, /b/<board>/t/<message id>. */

import { signal } from '@preact/signals'
import { DEFAULT_BOARD } from './api'

export type Route =
  | { view: 'board'; board: string }
  | { view: 'channel'; board: string; channel: string }
  | { view: 'thread'; board: string; id: string; focus?: string }

export function parse(pathname: string, search = ''): Route {
  const parts = pathname.split('/').filter(Boolean)
  if (parts[0] !== 'b' || !parts[1]) return { view: 'board', board: DEFAULT_BOARD }
  const board = decodeURIComponent(parts[1]).toLowerCase()
  if (parts[2] === 'c' && parts.length > 3)
    return { view: 'channel', board, channel: parts.slice(3).join('/') }
  if (parts[2] === 't' && parts[3]) {
    const focus = new URLSearchParams(search).get('m') ?? undefined
    return {
      view: 'thread',
      board,
      id: decodeURIComponent(parts.slice(3).join('/')),
      ...(focus ? { focus } : {}),
    }
  }
  return { view: 'board', board }
}

export function href(r: Route): string {
  const b = `/b/${encodeURIComponent(r.board)}`
  switch (r.view) {
    case 'board':
      return b
    case 'channel':
      return `${b}/c/${r.channel.split('/').map(encodeURIComponent).join('/')}`
    case 'thread':
      return `${b}/t/${encodeURIComponent(r.id)}${r.focus ? `?m=${encodeURIComponent(r.focus)}` : ''}`
  }
}

export const route = signal<Route>(
  typeof location === 'undefined'
    ? { view: 'board', board: DEFAULT_BOARD }
    : parse(location.pathname, location.search),
)

export function navigate(to: Route | string, replace = false) {
  const url = typeof to === 'string' ? to : href(to)
  const next = typeof to === 'string' ? parse(url.split('?')[0]!, url.split('?')[1] ?? '') : to
  if (url !== location.pathname + location.search)
    history[replace ? 'replaceState' : 'pushState'](null, '', url)
  route.value = next
}

export function listen() {
  addEventListener('popstate', () => {
    route.value = parse(location.pathname, location.search)
  })
}

/** For <a href> clicks: plain left clicks route in place, modified clicks keep the browser's behavior. */
export function onLinkClick(e: MouseEvent, to: Route) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  navigate(to)
}
