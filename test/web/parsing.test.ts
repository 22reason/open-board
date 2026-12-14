import { describe, expect, it } from 'vitest'
import { matches, parseFilter, toQuery } from '../../web/src/filter'
import { parseLabels } from '../../web/src/labels'
import { mentionAt, suggest } from '../../web/src/mentions'
import { rank, score, tree } from '../../web/src/nav'
import { href, parse } from '../../web/src/router'
import { msg } from './helpers'

describe('router', () => {
  it('reads and writes the three routes', () => {
    expect(parse('/')).toEqual({ view: 'board', board: 'general' })
    expect(parse('/b/ops')).toEqual({ view: 'board', board: 'ops' })
    expect(parse('/b/general/c/www/production')).toEqual({
      view: 'channel',
      board: 'general',
      channel: 'www/production',
    })
    expect(parse('/b/general/t/812', '?m=815')).toEqual({
      view: 'thread',
      board: 'general',
      id: '812',
      focus: '815',
    })
    for (const r of [
      { view: 'channel', board: 'general', channel: 'www/production' },
      { view: 'thread', board: 'ops', id: 'key:ob:user:ada:00ff' },
    ] as const)
      expect(parse(href(r).split('?')[0]!)).toEqual(r)
  })
})

describe('filter', () => {
  it('splits text, label: and by:', () => {
    const f = parseFilter('deploy failed label:status=open label:kind by:@ada')
    expect(f).toEqual({ text: 'deploy failed', labels: ['status=open', 'kind'], by: ['ada'] })
    expect(toQuery(f, 'dev')).toEqual({
      channel: 'dev',
      text: 'deploy failed',
      label: ['status=open', 'kind'],
      by: 'ada',
    })
  })

  it('matches locally on the root or its latest reply', () => {
    const root = msg({ id: '1', text: 'Deploy failed', labels: { status: 'open' } })
    const last = msg({ id: '2', re: '1', text: 'rolled back' }, { actor: 'ob:user:bob', handle: 'bob' })
    expect(matches(parseFilter('deploy'), root, last)).toBe(true)
    expect(matches(parseFilter('rolled'), root, last)).toBe(true)
    expect(matches(parseFilter('label:status=open|done'), root)).toBe(true)
    expect(matches(parseFilter('label:status=done'), root)).toBe(false)
    expect(matches(parseFilter('by:bob'), root, last)).toBe(true)
    expect(matches(parseFilter('by:carol'), root, last)).toBe(false)
  })
})

describe('sidebar and palette', () => {
  it('groups channels by path prefix, adding headings for bare prefixes', () => {
    expect(
      tree(['dev', 'www/production', 'www/preview', 'ci/a/b']).map((r) => [r.path, r.depth, r.channel]),
    ).toEqual([
      ['ci', 0, false],
      ['ci/a', 1, false],
      ['ci/a/b', 2, true],
      ['dev', 0, true],
      ['www', 0, false],
      ['www/preview', 1, true],
      ['www/production', 1, true],
    ])
  })

  it('ranks prefix, then segment start, then subsequence matches', () => {
    expect(rank('pro', ['www/production', 'prod', 'xpro', 'p-r-o'], (x) => x)).toEqual([
      'prod',
      'www/production',
      'xpro',
      'p-r-o',
    ])
    expect(score('zz', 'dev')).toBeNull()
  })
})

describe('composer helpers', () => {
  const actors = [
    { id: 'a', kind: 'person' as const, handle: 'ada', name: 'Ada', avatar: null },
    { id: 'b', kind: 'agent' as const, handle: 'ada/fx', name: 'fx', avatar: null },
    { id: 'c', kind: 'person' as const, handle: 'bob', name: 'Bob', avatar: null },
  ]
  it('finds the @word before the caret', () => {
    expect(mentionAt('hi @ad', 6)).toEqual({ start: 3, query: 'ad' })
    expect(mentionAt('mail me@ad', 10)).toBeNull()
    expect(mentionAt('@', 1)).toEqual({ start: 0, query: '' })
  })
  it('suggests handles that start with the query first', () => {
    expect(suggest(actors, 'ad').map((a) => a.handle)).toEqual(['ada', 'ada/fx'])
    expect(suggest(actors, 'fx').map((a) => a.handle)).toEqual(['ada/fx'])
  })
  it('parses label edits and refuses what the board would', () => {
    expect(parseLabels('status=open -owner kind=')).toEqual({
      set: { status: 'open' },
      unset: ['owner', 'kind'],
    })
    expect(parseLabels('board.task=ready')).toMatch(/board/)
    expect(parseLabels('Bad=1')).toMatch(/label key/)
    expect(parseLabels('status')).toMatch(/value/)
  })
})
