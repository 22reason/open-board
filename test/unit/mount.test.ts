import { describe, expect, it } from 'vitest'
import { parseMount } from '../../src/worker/index'

const env = { PUBLIC_URL: '' }

describe('parseMount', () => {
  it('maps /api/board to the general board', () => {
    expect(parseMount(new URL('https://b.example/api/board/messages/12'), env)).toEqual({
      board: 'general',
      url: 'https://b.example/api/board',
      rest: '/messages/12',
    })
  })

  it('lowercases a named board and keeps its public URL', () => {
    expect(parseMount(new URL('https://b.example/api/boards/Security/threads'), env)).toEqual({
      board: 'security',
      url: 'https://b.example/api/boards/Security',
      rest: '/threads',
    })
  })

  it('prefers PUBLIC_URL for the mount origin', () => {
    expect(
      parseMount(new URL('http://127.0.0.1/api/board'), { PUBLIC_URL: 'https://board.acme.dev/' })?.url,
    ).toBe('https://board.acme.dev/api/board')
  })

  it('ignores paths outside the mount', () => {
    expect(parseMount(new URL('https://b.example/c/dev'), env)).toBeNull()
    expect(parseMount(new URL('https://b.example/api/boards/'), env)).toBeNull()
  })
})
