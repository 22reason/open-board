import { checkDefinition, checkValue } from '@vercel/board/schemas'
import { RE2JS } from 're2js'
import { describe, expect, it } from 'vitest'
import {
  alternatives,
  CLASS_MAX,
  checkerFor,
  classCost,
  compile,
  costProblem,
  countNodes,
  DFA_WORK_MAX,
  explore,
  foldCost,
  hintFor,
  patternProblem,
  problemPath,
  takePatterns,
} from '../../src/board/patterns'

describe('patternProblem', () => {
  const problem = (source: string) => patternProblem({ at: '/properties/a', source })

  it('takes what compiles as ECMAScript with u and in RE2', () => {
    for (const p of [
      '^[^\\r\\n]+$',
      '^(a+)+$',
      '(?i:\\bsee\\b)|\\.\\.\\.|\u2026',
      '^\\p{L}+$',
      '(?s:.)(?m:^)',
      'x.{0,1000}y',
      '[.!?]\\s+[A-Z][\\s\\S]*?',
    ]) {
      expect(problem(p), p).toBeNull()
    }
  })

  it('refuses ECMAScript syntax errors in their words, then what RE2 refuses in its', () => {
    expect(problem('(a')).toMatch(/^"pattern" at \/properties\/a: Invalid regular expression: /)
    expect(problem('\\pL')).toMatch(/^"pattern" at \/properties\/a: Invalid regular expression: /)
    for (const [p, construct] of [
      ['(?=a)', '`(?='],
      ['(?<!a)', '`(?<'],
      ['(a)\\1', '`\\1`'],
      ['a{1001}', '`{1001}`'],
      ['\\u00e9', '`\\u`'],
    ] as [string, string][]) {
      expect(problem(p), p).toMatch(/^"pattern" at \/properties\/a: patterns run in RE2, /)
      expect(problem(p), p).toContain(construct)
    }
    // Valid in both, read differently.
    expect(problem('[^]')).toMatch(/^"pattern" at \/properties\/a: ECMAScript reads `\[\]` or `\[\^\]`/)
    expect(problem('[[:alpha:][x]')).toMatch(/^"pattern" at \/properties\/a: RE2 reads `\[:`/)
    expect(problem('(a')).toMatch(/^"pattern" at \/properties\/a: Invalid regular expression: /)
    expect(problem('a'.repeat(1025))).toBe(
      '"pattern" at /properties/a is 1025 characters; a pattern is at most 1024',
    )
    expect(patternProblem({ at: '', source: 7 as never })).toBe('"pattern" takes a string')
  })
})

describe('costProblem', () => {
  const at = (source: string, i = 0) => ({ at: `/properties/p${i}`, source })

  it("counts each source once, and a schema's distinct sources together", () => {
    // (?s:.{190}) takes about 370,000 of a schema's 400,000 build steps: two different ones are over.
    expect(costProblem([at('(?s:.{190})', 0), at('(?s:.{190})', 1)])).toBeNull()
    expect(costProblem([at('(?s:.{190})', 0), at('(?s:.{189})', 1)])).toMatch(
      /^"pattern" at \/properties\/p1: a schema's patterns take at most 400,000 steps to build/,
    )
  })

  it('builds each top-level alternative alone, so the costs of an alternation add', () => {
    expect(alternatives('a|(b|c)|[|]|\\||d')).toEqual(['a', '(b|c)', '[|]', '\\|', 'd'])
    expect(alternatives('(?i:a)|b|b')).toEqual(['(?i:a)', 'b'])
    // As one program the phrases are 475 states; as alternatives, tens each.
    const phrases = '(?i:\\bsee the (?:details|report)\\b)|(?i:\\bas (?:discussed|agreed)\\b)'
    const whole = explore(compile(`(?:${phrases})`), DFA_WORK_MAX)
    const parts = alternatives(phrases).map((part) => explore(compile(part), DFA_WORK_MAX))
    const work = (size: ReturnType<typeof explore>) => ('work' in size ? size.work : Number.POSITIVE_INFINITY)
    expect(parts.reduce((n, size) => n + work(size), 0)).toBeLessThan(work(whole))
  })

  it('takes at most 16 different programs a schema, literals too, and the same one any number of times', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => at(`x${i}y?`, i))
    expect(costProblem(many(16))).toBeNull()
    expect(costProblem([...many(16), at('x0y?', 16)])).toBeNull()
    expect(costProblem(many(17))).toMatch(
      /^"pattern" at \/properties\/p16: a schema has at most 16 different/,
    )
    // Each alternative counts, a literal too: each is a search of the whole string.
    for (const last of ['a+|b+', 'abc|abd']) {
      expect(costProblem([...many(15), at(last, 15)]), last).toMatch(
        /^"pattern" at \/properties\/p15: a schema has at most 16/,
      )
    }
    // 8 copies of \p{L} is 5,472 ranges: one is under the 10,000, two different ones are over.
    const letters = (tail: string, i: number) => at(`[${'\\p{L}'.repeat(8)}]${tail}`, i)
    expect(costProblem([letters('x', 0), letters('x', 1)])).toBeNull()
    expect(costProblem([letters('x', 0), letters('y', 1)])).toMatch(
      /^"pattern" at \/properties\/p1: a schema's patterns parse at most 10,000 class ranges/,
    )
  })

  it('builds nothing for literals or past a match, and sizes one-pass patterns, whose matcher is off', () => {
    const size = (source: string) => explore(compile(source), DFA_WORK_MAX)
    expect(size('a'.repeat(1024))).toEqual({ states: 0, work: 0, width: 0 })
    expect(size('^ab?c$')).toMatchObject({ states: expect.any(Number), width: expect.any(Number) })
    expect((compile('^ab?c$') as unknown as { re2Input: { onepass: unknown } }).re2Input.onepass).toBeNull()
    expect(
      (RE2JS.compile('^ab?c$') as unknown as { re2Input: { onepass: unknown } }).re2Input.onepass,
    ).not.toBeNull()
    // Its prefilter, literal searches run before the DFA, is off too.
    const prefilter = (re: unknown) => (re as { re2Input: { prefilter: unknown } }).re2Input.prefilter
    expect(prefilter(RE2JS.compile('(?:ab|cd)(?:ef|gh)'))).not.toBeNull()
    expect(prefilter(compile('(?:ab|cd)(?:ef|gh)'))).toBeNull()
    // Unanchored, it matches at the first x: what comes after is never built.
    expect(size('x.{0,1000}')).toMatchObject({ states: expect.any(Number) })
    expect(size('x.{0,1000}y')).toEqual({ problem: 'work' })
  })
})

describe('foldCost', () => {
  it('counts the runes a bracket range spans inside the fold range, when (?i) is on anywhere', () => {
    expect(foldCost('[\u4e00-\u9fa5]')).toBe(0)
    expect(foldCost('(?i:[\u4e00-\u9fa5])')).toBe(20_902)
    expect(foldCost('(?i:[a-z\\x41-\\x5a])x')).toBe(52)
    expect(foldCost('(?i:[\\-\\]a\\p{L}\\d-])')).toBe(0)
    // Spanning the whole fold range is one append.
    expect(foldCost('(?i:[\\x00-\u{10FFFF}])')).toBe(0)
    expect(foldCost(`(?i:[${'B-\u{1E900}'.repeat(2)}])`)).toBe(2 * (0x1e900 - 0x42 + 1))
  })
})

describe('classCost', () => {
  it("counts each \\p escape's table ranges, twice under (?i), and skips escaped backslashes", () => {
    expect(classCost('[\\p{L}]')).toBe(684)
    expect(classCost('\\p{L}\\P{N}')).toBe(684 + 146)
    expect(classCost('(?i:\\p{L})')).toBe(2 * 684)
    expect(classCost('\\\\p{L}')).toBe(0)
    expect(classCost('\\p{Nope}x')).toBe(0)
    expect(classCost(`[${'\\p{L}'.repeat(74)}]`)).toBeGreaterThan(CLASS_MAX)
  })
})

describe('checkerFor', () => {
  it('answers as checkValue does, word for word, where RE2 and ECMAScript agree', () => {
    const schema = {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: {
        id: { type: 'string', pattern: '^[a-z]+-\\d+$', minLength: 3, format: 'hostname' },
        n: { type: 'integer', minimum: 1, not: { const: 13 } },
        tags: { type: 'array', maxItems: 2, items: { type: 'string', pattern: '^#' } },
        pair: { type: 'array', items: [{ enum: ['a', 'b'] }, { type: 'string', pattern: 'z$' }] },
        kind: {
          oneOf: [{ const: 'x' }, { type: 'string', pattern: '^y' }, { type: 'string', pattern: 'y$' }],
        },
        any: { anyOf: [{ type: 'number' }, { type: 'string', pattern: '^\\d+$' }] },
        all: { allOf: [{ type: 'string' }, { pattern: 'a' }, { not: { pattern: 'b' } }] },
        open: { type: 'object', additionalProperties: { type: 'string', pattern: '^ok$' } },
        never: false,
      },
    }
    const check = checkerFor(schema)
    for (const value of [
      { id: 'ab-1' },
      {},
      { id: 7 },
      { id: 'a-' },
      { id: 'AB-1' },
      { id: 'ab-1', n: 0 },
      { id: 'ab-1', n: 13 },
      { id: 'ab-1', tags: ['#a', 'b'] },
      { id: 'ab-1', tags: ['#a', '#b', '#c'] },
      { id: 'ab-1', pair: ['a', 'xz', 'free'] },
      { id: 'ab-1', pair: ['a', 'zx'] },
      { id: 'ab-1', pair: ['c'] },
      { id: 'ab-1', kind: 'x' },
      { id: 'ab-1', kind: 'yay' },
      { id: 'ab-1', kind: 'y' },
      { id: 'ab-1', kind: 'q' },
      { id: 'ab-1', any: '12' },
      { id: 'ab-1', any: '1a' },
      { id: 'ab-1', all: 'a' },
      { id: 'ab-1', all: 'ab' },
      { id: 'ab-1', all: 'c' },
      { id: 'ab-1', open: { a: 'ok', b: 'no' } },
      { id: 'ab-1', never: 1 },
      { id: 'ab-1', extra: 1 },
    ]) {
      expect(check(schema, value), JSON.stringify(value)).toBe(checkValue(schema as never, value as never))
    }
    // Without patterns it is checkValue.
    expect(checkerFor({ type: 'object' })).toBe(checkValue)
  })
})

describe('takePatterns', () => {
  it('takes pattern keywords from subschemas only, and says where each was', () => {
    const schema = {
      type: 'object',
      properties: {
        pattern: { type: 'string', enum: [{ pattern: 'data' }] },
        a: { type: 'string', pattern: '^a', not: { pattern: 'b' } },
        list: { type: 'array', items: { anyOf: [{ pattern: 'c' }] } },
      },
    }
    const { rest, patterns } = takePatterns(schema)
    expect(patterns).toEqual([
      { at: '/properties/a', source: '^a' },
      { at: '/properties/a/not', source: 'b' },
      { at: '/properties/list/items/anyOf/0', source: 'c' },
    ])
    expect(rest).toEqual({
      type: 'object',
      properties: {
        pattern: { type: 'string', enum: [{ pattern: 'data' }] },
        a: { type: 'string', not: {} },
        list: { type: 'array', items: { anyOf: [{}] } },
      },
    })
  })
})

describe('countNodes', () => {
  it('counts as checkDefinition does, so 512 is the same limit', () => {
    const sized = (m: number) => ({
      type: 'object',
      properties: { a: { type: 'string' }, e: { enum: Array.from({ length: m }, (_, i) => i) } },
    })
    // The largest one checkDefinition takes counts 512 here; one more value is over on both.
    let m = 0
    while (checkDefinition(sized(m + 1)) === null) m++
    expect(countNodes(sized(m))).toBe(512)
    expect(countNodes(sized(m + 1))).toBeGreaterThan(512)
  })
})

describe('problemPath and hintFor', () => {
  it('reads the field from a checkValue problem', () => {
    expect(problemPath('steps[0].do must be at most 160 characters')).toBe('steps[0].do')
    expect(problemPath('why matches what it must not')).toBe('why')
    expect(problemPath('options[2] is missing')).toBe('options[2]')
    expect(problemPath("extra isn't one of its fields")).toBe('extra')
    expect(problemPath('it must be an object')).toBe('')
  })

  it('finds the deepest description, through items and additionalProperties', () => {
    const schema = {
      type: 'object',
      description: 'top',
      properties: {
        list: { type: 'array', items: { type: 'object', properties: { x: { description: 'x!' } } } },
      },
      additionalProperties: { type: 'string', description: 'any other field is text' },
    }
    expect(hintFor(schema, { list: [{ x: 1 }] }, 'list[0].x')).toBe('x!')
    expect(hintFor(schema, { list: [{ y: 1 }] }, 'list[0].y')).toBe('top')
    expect(hintFor(schema, { other: 1 }, 'other')).toBe('any other field is text')
  })
})
