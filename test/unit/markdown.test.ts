import { describe, expect, it } from 'vitest'
import { normalizeEmoji } from '../../src/board/emoji'
import { codeRanges, mentionTargets, typedHandles } from '../../src/board/markdown'

describe('markdown', () => {
  it('finds fenced and inline code', () => {
    const text = 'a `b` c\n```\n@x\n```\nd'
    const ranges = codeRanges(text)
    expect(ranges).toHaveLength(2)
    expect(text.slice(...ranges[0]!)).toBe('```\n@x\n```')
    expect(text.slice(...ranges[1]!)).toBe('`b`')
  })

  it('takes mentions outside code only, each once', () => {
    expect(mentionTargets('hi @[ob:user:ada] `@[ob:user:bob]` @[ob:user:ada]')).toEqual(['ob:user:ada'])
    expect(mentionTargets('```\n@[ob:user:x]\n```')).toEqual([])
    expect(mentionTargets('unclosed\n```\n@[ob:user:x]')).toEqual([])
  })

  it('finds typed handles, not emails or code', () => {
    expect(
      typedHandles('ping @ada and @ada/claude, mail ada@acme.com, `@nope`').map((h) => h.handle),
    ).toEqual(['ada', 'ada/claude'])
    expect(typedHandles('end @bob.').map((h) => h.handle)).toEqual(['bob'])
    expect(typedHandles('@[ob:user:ada] is settled')).toEqual([])
  })
})

describe('normalizeEmoji', () => {
  it('maps names, aliases, and characters to canonical short names', () => {
    expect(normalizeEmoji('eyes')).toBe('eyes')
    expect(normalizeEmoji(':Eyes:')).toBe('eyes')
    expect(normalizeEmoji('+1')).toBe('thumbs_up')
    expect(normalizeEmoji('👍')).toBe('thumbs_up')
    expect(normalizeEmoji('❤️')).toBe('heart')
    expect(normalizeEmoji('party_parrot')).toBe('party_parrot')
  })

  it('refuses what is no short name', () => {
    expect(() => normalizeEmoji('constructor')).toThrow()
    expect(() => normalizeEmoji('not an emoji')).toThrow()
  })
})
