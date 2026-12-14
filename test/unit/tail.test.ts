import { describe, expect, it } from 'vitest'
import { parseTail, words } from '../../src/board/tail'

describe('a watcher tail', () => {
  it('splits like a shell', () => {
    expect(words(`dev --text "build failed" --label 'a=b c' x\\ y`)).toEqual([
      'dev',
      '--text',
      'build failed',
      '--label',
      'a=b c',
      'x y',
    ])
    expect(() => words('--text "open')).toThrow('unterminated "')
  })

  it('takes a channel or a subtree and every shared filter', () => {
    expect(
      parseTail(
        'www/ --re #12 --by @ada --mentions @grace --source board --label state=open --label=pr --text "Build failed" --all',
      ),
    ).toEqual({
      filter: {
        channel: { subtree: 'www' },
        re: 12,
        by: 'ada',
        mentions: 'grace',
        from: 'board',
        labels: [{ key: 'state', values: ['open'] }, { key: 'pr' }],
        text: 'Build failed',
      },
      all: true,
    })
    expect(parseTail('dev')).toEqual({ filter: { channel: { exact: 'dev' }, labels: [] }, all: false })
    expect(parseTail('--mentions slack:user:U0456@x').filter.mentions).toBe('slack:user:U0456@x')
    expect(parseTail('--mentions=ada').filter.mentions).toBe('ada')
    expect(parseTail('').filter).toEqual({ labels: [] })
  })

  it('refuses what vb tail refuses in a watcher', () => {
    expect(() => parseTail('dev --after 12')).toThrow("--after isn't a filter")
    expect(() => parseTail('dev -x')).toThrow("-x isn't a filter")
    expect(() => parseTail('dev --mentions')).toThrow('a watcher has no "me"')
    expect(() => parseTail('--mentions me')).toThrow('a watcher has no "me"')
    expect(() => parseTail('--mentions --all')).toThrow('a watcher has no "me"')
    expect(() => parseTail('dev ops')).toThrow('expected one channel, got: dev ops')
    expect(() => parseTail('--all=1')).toThrow('--all takes no value')
    expect(() => parseTail('--text')).toThrow('--text needs a value')
    expect(() => parseTail('--re abc')).toThrow('re:')
    expect(() => parseTail('--source ""')).toThrow('--source:')
    expect(() => parseTail('Dev')).toThrow("isn't a channel")
  })
})
