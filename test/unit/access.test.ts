import { describe, expect, it } from 'vitest'
import { compileCan, FULL, parseCanHeader } from '../../src/board/access'
import { HttpError } from '../../src/protocol/wire'

const code = (fn: () => unknown) => {
  try {
    fn()
  } catch (e) {
    return e instanceof HttpError ? `${e.status} ${e.code}` : String(e)
  }
  return 'ok'
}

describe('compileCan', () => {
  it('gives everything for all, and says so', () => {
    expect(FULL.full).toBe(true)
    expect(FULL.can('manage', 'any/thing')).toBe(true)
    expect(FULL.summary()).toEqual({ '*': ['read', 'post', 'react', 'label', 'sync', 'manage'] })
  })

  it('lets the most specific pattern decide alone', () => {
    const a = compileCan({ '*': ['read'], 'dev/': ['read', 'post'], 'dev/secret': [] })
    expect(a.can('post', 'dev')).toBe(true) // a subtree covers its base
    expect(a.can('post', 'dev/web')).toBe(true)
    expect(a.readable('dev/secret')).toBe(false)
    expect(a.can('post', 'ops')).toBe(false)
    expect(a.readable('ops')).toBe(true)
    expect(a.full).toBe(false)
  })

  it('implies read from react, label, and sync, and everything from manage', () => {
    const a = compileCan({ x: ['label'], y: ['manage'] })
    expect(a.readable('x')).toBe(true)
    expect(a.can('post', 'x')).toBe(false)
    expect(a.can('react', 'y')).toBe(true)
  })

  it('refuses a bad pattern or permission', () => {
    expect(code(() => compileCan({ 'Not A Channel': 'all' }))).toBe('400 invalid_request')
    expect(code(() => compileCan({ x: ['fly' as never] }))).toBe('400 invalid_request')
  })

  it('knows everywhere and under', () => {
    const a = compileCan({ '*': 'all', 'c/secret/': [] })
    expect(a.everywhere('read')).toBe(false)
    expect(a.under('manage', 'c/')).toBe(false)
    expect(a.under('manage', 'c/ci/')).toBe(true)
    expect(a.under('manage', 'other')).toBe(true)
    expect(compileCan('all').everywhere('manage')).toBe(true)
  })
})

describe('narrow', () => {
  it('never widens, and summarizes to what is left', () => {
    const narrowed = FULL.narrow(compileCan(parseCanHeader('conformance=read')))
    expect(narrowed.summary()).toEqual({ conformance: ['read'] })
    expect(narrowed.readable('conformance')).toBe(true)
    expect(narrowed.can('post', 'conformance')).toBe(false)
    expect(narrowed.readable('elsewhere')).toBe(false)
    const bot = compileCan({ 'ci/': ['read', 'post'] }).narrow(compileCan('all'))
    expect(bot.can('post', 'ci/x')).toBe(true)
    expect(bot.can('label', 'ci/x')).toBe(false)
  })

  it('round-trips through toJSON for a hibernated socket', () => {
    const narrowed = FULL.narrow(compileCan({ 'a/': ['read'] }))
    const again = compileCan(narrowed.toJSON()[0]!).narrow(compileCan(narrowed.toJSON()[1]!))
    expect(again.summary()).toEqual(narrowed.summary())
  })
})

describe('sqlReadable', () => {
  it('is 1 for full access and a CASE with ranges otherwise', () => {
    expect(FULL.sqlReadable('c').sql).toBe('1')
    const frag = compileCan({ 'a_b/': ['read'], x: [] }).sqlReadable('c')
    expect(frag.sql).not.toContain('LIKE')
    expect(frag.params).toEqual(['x', 'a_b', 'a_b/', 'a_b0'])
  })
})

describe('parseCanHeader', () => {
  it('reads patterns, all, and none', () => {
    expect(parseCanHeader('dev/=read,post;ci/=read')).toEqual({ 'dev/': ['read', 'post'], 'ci/': ['read'] })
    expect(parseCanHeader('all')).toBe('all')
    expect(parseCanHeader('dev/=all')).toEqual({ 'dev/': 'all' })
    expect(parseCanHeader('x=')).toEqual({ x: [] })
  })

  it('answers 400 invalid_scope for what it cannot read', () => {
    expect(code(() => parseCanHeader('dev/=fly'))).toBe('400 invalid_scope')
    expect(code(() => parseCanHeader('Bad Pattern=read'))).toBe('400 invalid_scope')
    expect(code(() => parseCanHeader(`a=${'read,'.repeat(1000)}`))).toBe('400 invalid_scope')
    expect(code(() => parseCanHeader(''))).toBe('400 invalid_scope')
  })
})
