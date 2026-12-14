import { describe, expect, it, vi } from 'vitest'
import {
  type Actions,
  type Ctx,
  dispatch,
  display,
  helpRows,
  KEYS,
  keyName,
  lookup,
} from '../../web/src/keys'

const channel: Ctx = { view: 'channel', typing: false, overlay: false }
const thread: Ctx = { view: 'thread', typing: false, overlay: false }
const action = (key: string, ctx: Ctx, mods: Partial<KeyboardEvent> = {}) =>
  lookup({ key, ...mods }, ctx)?.action

function spyActions(): Actions {
  const names: (keyof Actions)[] = [
    'palette',
    'next',
    'prev',
    'open',
    'back',
    'compose',
    'reply',
    'edit',
    'label',
    'react',
    'remove',
    'filter',
    'help',
  ]
  return Object.fromEntries(names.map((n) => [n, vi.fn()])) as unknown as Actions
}

describe('key table', () => {
  it('maps the spec keys to actions', () => {
    expect(action('k', channel, { metaKey: true })).toBe('palette')
    expect(action('k', channel, { ctrlKey: true })).toBe('palette')
    expect(action('j', channel)).toBe('next')
    expect(action('k', channel)).toBe('prev')
    expect(action('Enter', channel)).toBe('open')
    expect(action('o', channel)).toBe('open')
    expect(action('Escape', thread)).toBe('back')
    expect(action('c', channel)).toBe('compose')
    expect(action('r', thread)).toBe('reply')
    expect(action('e', thread)).toBe('edit')
    expect(action('l', thread)).toBe('label')
    expect(action('+', thread, { shiftKey: true })).toBe('react')
    expect(action('/', channel)).toBe('filter')
    expect(action('?', channel, { shiftKey: true })).toBe('help')
  })

  it('scopes keys to views', () => {
    expect(action('r', channel)).toBeUndefined()
    expect(action('/', thread)).toBeUndefined()
    expect(action('Enter', thread)).toBeUndefined()
  })

  it('leaves typing alone except for the palette and Esc', () => {
    const typing = { ...channel, typing: true }
    expect(action('j', typing)).toBeUndefined()
    expect(action('Enter', typing)).toBeUndefined()
    expect(action('?', typing)).toBeUndefined()
    expect(action('k', typing, { metaKey: true })).toBe('palette')
    expect(action('Escape', typing)).toBe('back')
  })

  it('only lets Esc, ? and the palette through an open overlay', () => {
    const over = { ...thread, overlay: true }
    expect(action('j', over)).toBeUndefined()
    expect(action('Escape', over)).toBe('back')
    expect(action('?', over)).toBe('help')
  })

  it('ignores modified and composing keys it does not bind', () => {
    expect(keyName({ key: 'j', altKey: true })).toBeNull()
    expect(keyName({ key: 'j', isComposing: true })).toBeNull()
    expect(keyName({ key: 'Enter', shiftKey: true })).toBeNull()
    expect(action('j', channel, { metaKey: true })).toBeUndefined()
  })

  it('dispatch runs the bound action and reports whether it handled the key', () => {
    const a = spyActions()
    expect(dispatch({ key: 'j' }, channel, a)).toBe(true)
    expect(a.next).toHaveBeenCalledOnce()
    expect(dispatch({ key: 'x' }, channel, a)).toBe(false)
  })

  it('drives the help overlay from the same table: every binding once, in groups', () => {
    const rows = helpRows().flatMap((g) => g.rows)
    expect(rows).toEqual(KEYS)
    expect(new Set(rows.map((r) => r.action)).size).toBe(KEYS.length)
    expect(display('mod+k', true)).toEqual(['⌘', 'K'])
    expect(display('mod+k', false)).toEqual(['Ctrl', 'K'])
    expect(display('Escape', true)).toEqual(['Esc'])
  })
})
