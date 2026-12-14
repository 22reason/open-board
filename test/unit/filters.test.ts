import { describe, expect, it } from 'vitest'
import { compileCan, FULL } from '../../src/board/access'
import { matchEvent, matchFacet, parseFilter, parseOlder, resolve } from '../../src/board/filters'
import type { Committed, Facet, Seq } from '../../src/board/log'
import { HttpError } from '../../src/protocol/wire'

const facet = (over: Partial<Facet> = {}): Facet => ({
  author: 'ob:user:ada',
  mentions: [],
  labels: {},
  rootLabels: null,
  text: 'hello',
  deleted: false,
  ...over,
})

const event = (over: Partial<Committed> = {}): Committed => ({
  seq: 10 as Seq,
  type: 'labels.changed',
  at: 0,
  messageId: 5 as Seq,
  threadId: 5 as Seq,
  channel: 'dev',
  author: 'ob:user:ada',
  actor: 'ob:user:ada',
  payload: {},
  bookkeeping: false,
  clientId: null,
  view: null,
  before: facet(),
  after: facet(),
  ...over,
})

const parse = (q: string) => resolve(parseFilter(new URLSearchParams(q)), 'ob:user:me', (v) => [v])

describe('parseFilter', () => {
  it('reads channels, subtrees, labels, and text', () => {
    const f = parseFilter(new URLSearchParams('channel=www/&label=status&label=kind=a|b&text=Hi&re=12'))
    expect(f).toEqual({
      channel: { subtree: 'www' },
      labels: [{ key: 'status' }, { key: 'kind', values: ['a', 'b'] }],
      text: 'Hi',
      re: 12,
    })
  })

  it('refuses malformed values with 400 invalid_request', () => {
    for (const q of [
      'channel=Not A Channel',
      'label=Bad Key',
      `text=${'x'.repeat(201)}`,
      'text=',
      're=abc',
    ]) {
      expect(() => parseFilter(new URLSearchParams(q)), q).toThrow(HttpError)
    }
  })

  it('reads a page older', () => {
    expect(parseOlder('790.771')).toEqual({ lastSeq: 790, rootId: 771 })
    expect(() => parseOlder('790')).toThrow(HttpError)
  })
})

describe('matchFacet', () => {
  it('matches labels on the message or its root', () => {
    const f = parse('label=status=open')
    expect(matchFacet(f, facet({ labels: { status: 'open' } }))).toBe(true)
    expect(matchFacet(f, facet({ rootLabels: { status: 'open' } }))).toBe(true)
    expect(matchFacet(f, facet({ labels: { status: 'done' } }))).toBe(false)
  })

  it('matches text in any case, and mentions by id or as written', () => {
    expect(matchFacet(parse('text=HELLO'), facet())).toBe(true)
    expect(matchFacet(parse('text=crème BRÛLÉE'), facet({ text: 'a crème brûlée' }))).toBe(true)
    expect(matchFacet(parse('mentions=me'), facet({ mentions: ['ob:user:me'] }))).toBe(true)
    expect(matchFacet(parse('mentions=ada@acme.com'), facet({ text: 'hi @[ada@acme.com]' }))).toBe(true)
    expect(matchFacet(parse('by=ob:user:bob'), facet())).toBe(false)
    expect(matchFacet(parse('from=slack'), facet())).toBe(false)
    expect(matchFacet(parse('from=board'), facet())).toBe(true)
  })
})

describe('matchEvent', () => {
  it('delivers an event when its message matched before or after it', () => {
    const f = parse('label=status=open')
    const leaving = event({
      before: facet({ labels: { status: 'open' } }),
      after: facet({ labels: { status: 'done' } }),
    })
    const entering = event({ before: facet(), after: facet({ labels: { status: 'open' } }) })
    const never = event({ before: facet(), after: facet({ labels: { status: 'done' } }) })
    expect(matchEvent(f, false, FULL, leaving)).toBe(true)
    expect(matchEvent(f, false, FULL, entering)).toBe(true)
    expect(matchEvent(f, false, FULL, never)).toBe(false)
  })

  it('hides unreadable channels, bookkeeping without all, and message-less events from filtered readers', () => {
    const none = parse('')
    expect(matchEvent(none, false, compileCan({ ops: 'all' }), event())).toBe(false)
    const seen = event({
      type: 'actor.seen',
      messageId: null,
      threadId: null,
      channel: null,
      bookkeeping: true,
    })
    expect(matchEvent(none, false, FULL, seen)).toBe(false)
    expect(matchEvent(none, true, FULL, seen)).toBe(true)
    expect(matchEvent(parse('channel=dev'), true, FULL, seen)).toBe(false)
    expect(matchEvent(none, true, compileCan({ dev: 'all' }), seen)).toBe(false)
    expect(matchEvent(parse('channel=dev/'), false, FULL, event({ channel: 'dev/web' }))).toBe(true)
    expect(matchEvent(parse('re=5'), false, FULL, event({ threadId: 6 as Seq }))).toBe(false)
  })
})
