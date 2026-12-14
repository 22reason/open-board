import { RE2JS } from 're2js'
import { describe, expect, it } from 'vitest'
import { alternatives, checkerFor, compile, isLiteral, takePatterns } from '../../src/board/patterns'
import answer from '../fixtures/bb/bb.answer@1.json'
import ask from '../fixtures/bb/bb.ask@1.json'
import legacy from '../fixtures/bb/bb.legacy-ask@1.json'
import { admin, type Client, client, ORIGIN, person, refusal, unique } from './helpers'

/** A person with manage at * on a board of its own, so schema names never collide. */
async function setup(): Promise<Client> {
  const name = unique('sch').toLowerCase()
  expect((await admin('/boards', { name })).status).toBe(201)
  return client((await person()).token, `${ORIGIN}/api/boards/${name}`)
}

const block = (id: string, data: unknown, extra = '') =>
  `\`\`\`json#${id}\n${JSON.stringify(data)}\n\`\`\`${extra}`

const errorOf = async (res: Response) => ((await res.json()) as { error: Record<string, string> }).error

const decision = {
  kind: 'decision',
  ask: 'Where should receipt photos live?',
  why: 'The receipt view stores a photo per receipt. Phone storage is free but photos vanish with the app. R2 keeps them and costs nothing at this size.',
  options: [{ label: 'Keep photos on the phone' }, { label: 'Upload photos to R2' }],
  pick: 0,
}
const action = {
  kind: 'action',
  ask: 'Add the DNS record that verifies receipts.example.com',
  why: 'Cloudflare needs a TXT record before it serves the receipts domain. It takes a minute.',
  steps: [
    {
      do: 'Add a TXT record',
      where: 'https://dash.cloudflare.com > example.com > DNS > Records',
      values: [
        { label: 'Name', value: '_cf-custom-hostname.receipts' },
        { label: 'Content', value: '4f1c2a9e-7b1d-4c55-9a43-0d2f7e6b8c31' },
      ],
      check: 'The record shows in the list with status Active',
    },
  ],
}

describe('POST /_ob/schemas', () => {
  const titled = {
    type: 'object',
    properties: {
      title: { type: 'string', pattern: '^[^\\r\\n]+$', description: 'One line: no line breaks.' },
    },
  }

  it('takes pattern, which POST /schemas still refuses', async () => {
    const c = await setup()
    const refused = await c.call('POST', '/schemas', { name: 'note', version: 1, schema: titled })
    expect(await refusal(refused)).toEqual([400, 'invalid_schema'])
    const res = await c.call('POST', '/_ob/schemas', { name: 'note', version: 1, schema: titled })
    expect(res.status).toBe(201)
    expect(((await res.json()) as { schema: unknown }).schema).toMatchObject({
      id: 'note@1',
      schema: titled,
      builtIn: false,
    })
    // The same again is no change; GET shows it whole.
    expect((await c.post('/_ob/schemas', { name: 'note', version: 1, schema: titled })).created).toBe(false)
    expect((await c.get('/schemas/note@1')).schema.schema).toEqual(titled)
    // Without patterns, the route takes what POST /schemas takes.
    const plain = { type: 'object', properties: { n: { type: 'integer' } } }
    expect((await c.call('POST', '/_ob/schemas', { name: 'plain', version: 1, schema: plain })).status).toBe(
      201,
    )
  })

  it('checks blocks against their patterns', async () => {
    const c = await setup()
    await c.post('/_ob/schemas', { name: 'note', version: 1, schema: titled })
    await c.post('/messages', { channel: 'n', text: block('note@1', { title: 'one line' }) })
    const res = await c.call('POST', '/messages', {
      channel: 'n',
      text: block('note@1', { title: 'two\nlines' }),
    })
    const error = await errorOf(res)
    expect(res.status).toBe(400)
    expect(error).toMatchObject({
      code: 'invalid_block',
      schema: 'note@1',
      path: 'title',
      hint: 'One line: no line breaks.',
    })
    expect(error.message).toBe('note@1: title must match ^[^\\r\\n]+$. title: One line: no line breaks.')
  })

  it('refuses a pattern that does not compile, with the SyntaxError', async () => {
    const c = await setup()
    const schema = { type: 'object', properties: { a: { type: 'string', pattern: '(unclosed' } } }
    const res = await c.call('POST', '/_ob/schemas', { name: 'bad', version: 1, schema })
    const error = await errorOf(res)
    expect([res.status, error.code]).toEqual([400, 'invalid_schema'])
    expect(error.message).toMatch(/^"pattern" at \/properties\/a: Invalid regular expression: .*\(unclosed/)
    // u-mode syntax: a lone ] compiles without u, not with it.
    const loose = { type: 'object', properties: { a: { type: 'string', pattern: 'a]' } } }
    expect(
      await refusal(await c.call('POST', '/_ob/schemas', { name: 'bad', version: 1, schema: loose })),
    ).toEqual([400, 'invalid_schema'])
  })

  it('refuses a pattern over 1,024 characters, and counts patterns as nodes', async () => {
    const c = await setup()
    const long = { type: 'object', properties: { a: { type: 'string', pattern: 'a'.repeat(1025) } } }
    const res = await c.call('POST', '/_ob/schemas', { name: 'long', version: 1, schema: long })
    expect((await errorOf(res)).message).toBe(
      '"pattern" at /properties/a is 1025 characters; a pattern is at most 1024',
    )
    expect(
      (
        await c.call('POST', '/_ob/schemas', {
          name: 'long',
          version: 1,
          schema: { ...long, properties: { a: { pattern: 'a'.repeat(1024) } } },
        })
      ).status,
    ).toBe(201)
    // Ten patterns and an enum of m values: 3 + 10 * 2 + 2 + m nodes. m = 487 is 512; 488 is one over,
    // and without its ten patterns it would be 503, so only counting them refuses it.
    const sized = (m: number) => ({
      type: 'object',
      properties: {
        ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}`, { pattern: 'x' }])),
        e: { enum: Array.from({ length: m }, (_, i) => i) },
      },
    })
    expect(
      (await c.call('POST', '/_ob/schemas', { name: 'sized', version: 1, schema: sized(487) })).status,
    ).toBe(201)
    const over = await c.call('POST', '/_ob/schemas', { name: 'sized', version: 2, schema: sized(488) })
    expect(await errorOf(over)).toMatchObject({
      code: 'invalid_schema',
      message: expect.stringMatching(/512 nodes/),
    })
  })

  it('takes pattern only where a schema goes: a property named pattern is a property', async () => {
    const c = await setup()
    const schema = {
      type: 'object',
      properties: { pattern: { type: 'string', enum: ['x'] } },
      allOf: [{ properties: { pattern: { pattern: '^x$' } } }],
    }
    expect((await c.call('POST', '/_ob/schemas', { name: 'odd', version: 1, schema })).status).toBe(201)
    await c.post('/messages', { channel: 'n', text: block('odd@1', { pattern: 'x' }) })
    expect(
      await refusal(
        await c.call('POST', '/messages', { channel: 'n', text: block('odd@1', { pattern: 'y' }) }),
      ),
    ).toEqual([400, 'invalid_block'])
  })

  it('needs manage at *', async () => {
    const name = unique('sch').toLowerCase()
    await admin('/boards', { name })
    const p = await person(undefined, { can: { 'dev/': 'all' } })
    const c = client(p.token, `${ORIGIN}/api/boards/${name}`)
    const res = await c.call('POST', '/_ob/schemas', { name: 'x', version: 1, schema: { type: 'object' } })
    expect(await refusal(res)).toEqual([403, 'forbidden'])
  })
})

describe('pattern cost', () => {
  it("refuses what RE2 can't run, or can't run at a fixed cost per character, naming the construct and where", async () => {
    const c = await setup()
    for (const [pattern, said] of [
      ['a(?=b)', '`(?='],
      ['a(?!b)', '`(?!'],
      ['(?<=a)b', '`(?<'],
      ['(?<!a)b', '`(?<'],
      ['(\\w)\\1', '`\\1`'],
      ['(?<x>a)\\k<x>', '`\\k`'],
      ['x.{0,9999}y', '`{0,9999}`'],
      // Within RE2's syntax, but their automata grow with the repeat: refused by size.
      ['x.{0,1000}y', 'steps to build'],
      ['x.{0,13}y', 'steps to build'],
      ['a[ab]{1000}c', 'steps to build'],
      ['(?:a|b|ab|ba|aab|bba){0,1000}c', 'steps to build'],
      // Found in review: cheap to register, but a first check would build their automata at up to
      // 37 µs a transition, or compile a 1.5M-unit program.
      ['(?s:(?:\\B.){351})', 'steps to build'],
      ['(?:\\b[a-z ]){324}', 'steps to build'],
      // Each alternative is its own automaton, about 228,000 steps each: 400,000 is a schema's.
      ['(?s:.{150})|(?s:.{149})', 'steps to build'],
      // Found in review: each literal alternative searches the whole string on every check, 24 ms
      // a warm write for 252 of them.
      [
        Array.from({ length: 252 }, (_, i) => `a${String.fromCharCode(0x100 + i)}b`).join('|'),
        'at most 16 different patterns',
      ],
      ['^[\\p{L}\\p{N}]{990}$', 'instructions and class ranges'],
      // RE2 case-folds a bracket range under (?i) one rune at a time (450 ms for this one), and
      // reads `[]` and `[:` where ECMAScript doesn't.
      [`(?i:[${'B-\u{1E900}'.repeat(199)}c])`, 'case-fold at most 50,000'],
      [`(?i:[]${'B-\u{1E900}'.repeat(199)}[x])`, 'ECMAScript reads `[]`'],
      // One class to RE2, [[:alph] then [x] to ECMAScript.
      ['[[:alpha:][x]', 'RE2 reads `[:`'],
      // RE2's parser sorts 199 copies of \p{L}'s 684 ranges before merging them: 18 to 29 ms to
      // compile a program that weighs about 1,375.
      [`[${'\\p{L}'.repeat(199)}]x`, 'class ranges of \\p{..}'],
    ] as [string, string][]) {
      const schema = { type: 'object', properties: { a: { type: 'string', not: { pattern } } } }
      const res = await c.call('POST', '/_ob/schemas', { name: 'slow', version: 1, schema })
      const error = await errorOf(res)
      expect([res.status, error.code], pattern).toEqual([400, 'invalid_schema'])
      expect(error.message, pattern).toMatch(/^"pattern" at \/properties\/a\/not: /)
      expect(error.message, pattern).toContain(said)
    }
  })

  // Deterministic noise over `alphabet`.
  const noise = (n: number, alphabet: string) => {
    let s = ''
    let x = 12345
    for (let i = 0; i < n; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff
      s += alphabet[(x >>> 16) % alphabet.length]
    }
    return s
  }
  // The patterns the review found the static check let through (each a second or more in
  // workerd on 3,000 characters with `new RegExp(p, 'u')`), the classic, and the largest
  // automata registration takes. Each text is 10,000 characters and holds the literals the
  // pattern needs, so a prefilter couldn't skip it; most end one character short of a match.
  const slow: [pattern: string, text: string][] = [
    ['^(?:\\s*\\w+)?(?:\\s*\\w+)?(?:\\s*\\w+)?$', `${noise(9_999, 'a ')}!`],
    ['^(?:a*)?(?:a*)?(?:a*)?b', `${'a'.repeat(9_998)}!b`],
    ['^(?:.*x)?(?:.*x)?(?:.*x)?y', `${'x'.repeat(9_998)}!y`],
    ['^ą*ą*ą*b', `${'ą'.repeat(9_998)}!b`],
    ['^[ąę]*[ąę]*[ąę]*b', `${noise(9_998, 'ąę')}!b`],
    ['^(?s:.*\\n.*\\n.*\\n)Z', `${'\n'.repeat(9_998)}!Z`],
    ['(?m:^)[\\s\\S]*x', `${'\n'.repeat(9_999)}x`],
    ['x.{0,1000}', `${'a'.repeat(9_999)}x`],
    ['^(a+)+$', `${'a'.repeat(9_999)}!`],
    ['x.{0,9}y', `${noise(9_999, 'xa')}y`],
    ['^.{0,1000}$', `${'a'.repeat(9_999)}!`],
    // Large automata, built on a first check.
    ['(?s:.{190})', 'a'.repeat(9_999)],
    ['(?:\\b[a-z ]){55}', 'a '.repeat(5_000)],
    // One-pass, which re2js's one-pass matcher would walk group by group at every character.
    [`^(?:${'('.repeat(480)}[ab]${')'.repeat(480)})*$`, `${'a'.repeat(9_999)}!`],
  ]
  const schema = {
    type: 'object',
    properties: Object.fromEntries(slow.map(([pattern], i) => [`p${i}`, { type: 'string', pattern }])),
  }

  it('runs the patterns review found slow, and ^(a+)+$, on 10,000 crafted characters in under 10 ms each', () => {
    // Warm re2js's code on a pattern of its own, as any earlier write would, so the first timing
    // below is that pattern's automaton and not V8 compiling the matcher.
    const warm = { type: 'string', pattern: 'q.{0,20}z' }
    checkerFor(warm)(warm, noise(9_999, 'qa'))
    const times: string[] = []
    for (const [i, [pattern, text]] of slow.entries()) {
      // The first run builds the DFA states it meets. A fresh checker compiles the pattern again,
      // so take the best of three cold ones, which keeps a GC pause out of the figure.
      let first = Number.POSITIVE_INFINITY
      for (let n = 0; n < 3; n++) {
        const check = checkerFor(schema)
        const t0 = performance.now()
        check(schema, { [`p${i}`]: text })
        first = Math.min(first, performance.now() - t0)
      }
      // Warm, a checker answers a string it has seen from memory, so run the compiled pattern
      // itself 20 times: what a check does for a string it hasn't.
      const re = compile(pattern)
      re.test(text)
      const t1 = performance.now()
      for (let n = 0; n < 20; n++) re.test(text)
      const each = (performance.now() - t1) / 20
      expect(first, pattern).toBeLessThan(10)
      expect(each, pattern).toBeLessThan(10)
      times.push(`${pattern.slice(0, 40)} ${first.toFixed(0)}/${each.toFixed(2)} ms`)
    }
    // The clock moves while code runs: V8's own engine on ^(a+)+$ over 24 characters shows.
    const t2 = performance.now()
    // biome-ignore lint/complexity/useRegexLiterals: built at run time with u, as checkValue builds it
    new RegExp('^(a+)+$', 'u').test(`${'a'.repeat(23)}!`)
    const backtracking = performance.now() - t2
    expect(backtracking).toBeGreaterThan(5)
    console.log(
      `pattern cost, first/each on 10,000 chars: ${times.join('; ')}; V8 on ^(a+)+$ over 24 chars: ${backtracking.toFixed(0)} ms`,
    )
  })

  it('builds the largest automaton a schema takes on a first write under 10 ms, and looks it up after', async () => {
    const c = await setup()
    // About 370,000 of the 400,000 build steps; its whole DFA is 192 states.
    const schema = { type: 'object', properties: { s: { type: 'string', pattern: '(?s:.{190})' } } }
    expect((await c.call('POST', '/_ob/schemas', { name: 'big', version: 1, schema })).status).toBe(201)
    let writes = 0
    const write = async () => {
      const t0 = performance.now()
      // A new string each write, so the checker's memory of verdicts can't answer it.
      writes++
      const res = await c.call('POST', '/messages', {
        channel: 'n',
        text: block('big@1', { s: `${'a'.repeat(writes)}b${'a'.repeat(9_800 - writes)}` }),
      })
      expect(res.status).toBe(201)
      return performance.now() - t0
    }
    const first = await write()
    const then = [await write(), await write(), await write()]
    expect(first).toBeLessThan(10)
    for (const t of then) expect(t).toBeLessThan(10)
    console.log(
      `pattern cost, (?s:.{190}) writes: first ${first.toFixed(0)} ms, then ${then.map((t) => t.toFixed(0)).join(', ')} ms`,
    )
  })

  it('runs a pattern once per string however many nodes repeat it, and caps different ones at 16', async () => {
    const c = await setup()
    // Each write's string is new, as a poster's would be, so the checker's memory of verdicts
    // can't answer it: `text(n)` changes one letter.
    const write = async (name: string, s: string) => {
      const t0 = performance.now()
      const res = await c.call('POST', '/messages', { channel: 'n', text: block(`${name}@1`, { s }) })
      return [res.status, performance.now() - t0] as const
    }
    const letters = (n: number) => `${'ą'.repeat(n)}ę${'ą'.repeat(9_869 - n)}q`
    // Also found in review: re2js's prefilter ran up to 32 literal searches per pattern before
    // the DFA, 20 ms a warm write for twelve of these; it's off now. Six fit the build cap.
    const chains = Array.from({ length: 6 }, (_, k) => ({
      pattern: Array.from({ length: 32 }, (_, j) => `(?:x${k}${j}|y${j})`).join(''),
    }))
    const ys = Array.from({ length: 32 }, (_, j) => `y${j}`).join('')
    const literals = (n: number) => `${'ą'.repeat(9_600)}${String.fromCodePoint(0x4e00 + n)}${ys}!`
    // Found in review: 62 nodes of one pattern took 24 to 28 ms on every warm write, and 40 to 46
    // ms refused, when hintFor re-ran each branch.
    const same = Array.from({ length: 62 }, () => ({ pattern: '[\\p{L}]{2}q$' }))
    const refused = [...same.slice(1), { pattern: '\\p{Lu}q$' }]
    // Sixteen different sources of the same automaton, each run on every character of Arabic-Indic
    // digits.
    const sources = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ pattern: `[\\p{Nd}]{2}q${'$'.repeat(i + 1)}` }))
    const digits = (n: number) => `${'٠'.repeat(n)}١${'٠'.repeat(9_869 - n)}q`
    const sixteen = sources(16)
    const times: string[] = []
    for (const [name, allOf, status, text] of [
      ['same', same, 201, letters],
      ['refused', refused, 400, letters],
      ['sixteen', sixteen, 201, digits],
      ['literals', chains, 201, literals],
    ] as const) {
      const schema = { type: 'object', properties: { s: { type: 'string', allOf } } }
      expect((await c.call('POST', '/_ob/schemas', { name, version: 1, schema })).status, name).toBe(201)
      await write(name, text(0))
      const warm: number[] = []
      for (let n = 1; n <= 3; n++) {
        const [code, t] = await write(name, text(n))
        expect(code, name).toBe(status)
        warm.push(t)
      }
      // The best of three, as above.
      expect(Math.min(...warm), name).toBeLessThan(10)
      times.push(`${name} ${warm.map((t) => t.toFixed(0)).join('/')}`)
    }
    const schema = { type: 'object', properties: { s: { type: 'string', allOf: sources(17) } } }
    const res = await c.call('POST', '/_ob/schemas', { name: 'seventeen', version: 1, schema })
    const error = await errorOf(res)
    expect([res.status, error.code]).toEqual([400, 'invalid_schema'])
    expect(error.message).toContain('at most 16 different patterns')
    console.log(`pattern cost, warm writes in ms: ${times.join('; ')}`)
  })

  it('registers each, and a first write of each as long as a message holds stays under 10 ms', async () => {
    const c = await setup()
    let registration = 0
    const times: string[] = []
    for (const [i, [pattern, text]] of slow.entries()) {
      const own = { type: 'object', properties: { s: { type: 'string', pattern } } }
      // A message is at most 10,000 characters, the block's fence and JSON included (\n is two).
      const value = text.slice(-Math.floor(9_900 / (JSON.stringify(text[0]).length - 2)))
      // Three copies, each its own schema and so compiled and built cold on its first write; the
      // best of three keeps a busy machine out of the figure.
      let took = Number.POSITIVE_INFINITY
      for (const copy of ['a', 'b', 'c']) {
        const name = `slow${i}${copy}`
        const t0 = performance.now()
        const made = await c.call('POST', '/_ob/schemas', { name, version: 1, schema: own })
        registration = Math.max(registration, performance.now() - t0)
        expect(made.status, `${pattern}: ${await made.clone().text()}`).toBe(201)
        const t1 = performance.now()
        const res = await c.call('POST', '/messages', {
          channel: 'n',
          text: block(`${name}@1`, { s: value }),
        })
        took = Math.min(took, performance.now() - t1)
        expect([201, 400], `${pattern}: ${await res.clone().text()}`).toContain(res.status)
      }
      expect(took, pattern).toBeLessThan(10)
      times.push(took.toFixed(0))
    }
    console.log(
      `pattern cost: slowest registration ${registration.toFixed(0)} ms; first writes in ms: ${times.join(', ')}`,
    )
  })
})

describe('invalid_block: path and hint', () => {
  const schema = {
    type: 'object',
    description: 'A deploy request.',
    required: ['steps'],
    properties: {
      env: { enum: ['prod', 'dev'] },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          required: ['do'],
          properties: {
            do: { type: 'string', maxLength: 10, description: 'The action, under 10 characters.' },
          },
        },
      },
    },
    allOf: [
      {
        description: 'Prod deploys need an approver.',
        anyOf: [{ properties: { env: { const: 'dev' } } }, { required: ['approver'] }],
      },
    ],
  }

  it('names the deepest field and its description on posts, edits, tasks, batches and schedules', async () => {
    const c = await setup()
    await c.post('/_ob/schemas', { name: 'deploy', version: 1, schema })
    const long = block('deploy@1', { steps: [{ do: 'ok' }, { do: 'far too long a step' }] })

    const post = await errorOf(await c.call('POST', '/messages', { channel: 'd', text: long }))
    expect(post).toMatchObject({
      code: 'invalid_block',
      schema: 'deploy@1',
      path: 'steps[1].do',
      hint: 'The action, under 10 characters.',
      message:
        'deploy@1: steps[1].do must be at most 10 characters. steps[1].do: The action, under 10 characters.',
    })

    // Missing field: the field's own place, the nearest description up the path.
    const missing = await errorOf(
      await c.call('POST', '/messages', { channel: 'd', text: block('deploy@1', {}) }),
    )
    expect(missing).toMatchObject({ path: 'steps', hint: 'A deploy request.' })

    // An allOf branch that fails on its own, with a description, says it better.
    const prod = await errorOf(
      await c.call('POST', '/messages', {
        channel: 'd',
        text: block('deploy@1', { env: 'prod', steps: [] }),
      }),
    )
    expect(prod).toMatchObject({ path: '', hint: 'Prod deploys need an approver.' })
    expect(prod.message).toMatch(/\. it: Prod deploys need an approver\.$/)

    const { message } = await c.post('/messages', { channel: 'd', text: 'plain' })
    const edit = await errorOf(await c.call('POST', `/messages/${message.id}/edit`, { text: long }))
    expect(edit).toMatchObject({ code: 'invalid_block', path: 'steps[1].do' })

    const task = await errorOf(await c.call('POST', '/tasks', { channel: 'd', text: long }))
    expect(task).toMatchObject({ code: 'invalid_block', path: 'steps[1].do' })

    const batch = await errorOf(
      await c.call('POST', '/tasks/batch', { channel: 'd', tasks: [{ text: 'fine' }, { text: long }] }),
    )
    expect(batch).toMatchObject({ code: 'invalid_block', path: 'steps[1].do' })
    expect(batch.message).toMatch(/^tasks\.1: deploy@1: steps\[1\]\.do/)

    const scheduled = await errorOf(
      await c.call('POST', '/schedules', { channel: 'd', text: long, in: '1h' }),
    )
    expect(scheduled).toMatchObject({ code: 'invalid_block', path: 'steps[1].do' })
  })

  it('leaves the verdict and message alone when nothing on the path has a description', async () => {
    const c = await setup()
    await c.post('/schemas', {
      name: 'bare',
      version: 1,
      schema: { type: 'object', properties: { n: { type: 'integer' } } },
    })
    const error = await errorOf(
      await c.call('POST', '/messages', { channel: 'd', text: block('bare@1', { n: 'x' }) }),
    )
    expect(error).toEqual({
      code: 'invalid_block',
      message: 'bare@1: n must be an integer',
      schema: 'bare@1',
      path: 'n',
    })
  })
})

describe("candidate A's bb schemas, in workerd", () => {
  it('compiles (?i:...) modifier groups with the u flag and in RE2, which runs them', () => {
    const source = '(?i:\\bsee (?:the )?details?\\b)'
    for (const vague of [new RegExp(source, 'u'), RE2JS.compile(source)]) {
      expect(vague.test('See the Details')).toBe(true)
      expect(vague.test('details')).toBe(false)
    }
  })

  it('registers bb.ask@1, bb.legacy-ask@1 and bb.answer@1, and checks an inbox item', async () => {
    const c = await setup()
    for (const s of [ask, legacy, answer]) {
      const res = await c.call('POST', '/_ob/schemas', s)
      expect(res.status, `${s.name}: ${await res.clone().text()}`).toBe(201)
    }
    // bb.ask@1 needs the extended route: its patterns.
    expect(await refusal(await c.call('POST', '/schemas', { ...ask, version: 2 }))).toEqual([
      400,
      'invalid_schema',
    ])

    for (const item of [decision, action]) {
      const res = await c.call('POST', '/tasks', {
        channel: 'inbox/lin',
        text: block('bb.ask@1', item, '\n\nDetails go here.'),
        hold: { kind: item.kind, reason: item.ask },
      })
      expect(res.status, await res.clone().text()).toBe(201)
    }

    const vague = { ...action, steps: [{ ...action.steps[0], do: 'Add the TXT record as discussed' }] }
    const res = await c.call('POST', '/tasks', {
      channel: 'inbox/lin',
      text: block('bb.ask@1', vague),
      hold: { kind: 'action', reason: vague.ask },
    })
    const error = await errorOf(res)
    expect(res.status).toBe(400)
    expect(error).toMatchObject({ code: 'invalid_block', schema: 'bb.ask@1', path: 'steps[0].do' })
    expect(error.hint).toMatch(/^The action, one short plain line under 160 characters/)
    expect(error.hint).toMatch(/Never 'see the details', 'in the report', 'as discussed'/)
    expect(error.message).toMatch(
      /^bb\.ask@1: steps\[0\]\.do matches what it must not\. steps\[0\]\.do: The action/,
    )

    // No lookbehind for links and paths. A phrase has spaces, so it can't sit inside one; a single
    // word needs neighbors that aren't letters, digits, `.`, `/` or `-`; `<...>` and `...` count anywhere.
    const where = (place: string) => ({ ...action, steps: [{ ...action.steps[0], where: place }] })
    for (const place of [
      'https://example.com/todo/notes-etc',
      'https://example.com/see-the-details',
      '/repo/fixme/notes.md > line 3',
    ]) {
      const res = await c.call('POST', '/messages', { channel: 'x', text: block('bb.ask@1', where(place)) })
      expect(res.status, `${place}: ${await res.clone().text()}`).toBe(201)
    }
    for (const place of [
      'Notes > see the details',
      'https://example.com/notes?q=see the details',
      'the TODO list',
      'https://example.com/<id>',
      'https://example.com/a...b',
    ]) {
      const error = await errorOf(
        await c.call('POST', '/messages', { channel: 'x', text: block('bb.ask@1', where(place)) }),
      )
      expect(error, place).toMatchObject({ code: 'invalid_block', path: 'steps[0].where' })
    }

    // Five sentences in `why`: the unrolled four-boundary pattern refuses it.
    const wordy = { ...decision, why: 'One. Two. Three. Four. Five.' }
    const five = await errorOf(
      await c.call('POST', '/messages', { channel: 'x', text: block('bb.ask@1', wordy) }),
    )
    expect(five).toMatchObject({ path: 'why', hint: expect.stringMatching(/^At most 4 short sentences/) })
    expect(
      (
        await c.call('POST', '/messages', {
          channel: 'x',
          text: block('bb.ask@1', { ...decision, why: 'One. Two. Three. Four.' }),
        })
      ).status,
    ).toBe(201)
  })

  it('registers bb.ask@1 and takes its first post inside 10 ms, refusing each vague wording', async () => {
    // A board of its own each time, so its Durable Object compiles and builds everything cold;
    // the best of three keeps a busy machine out of the figure.
    let registration = Number.POSITIVE_INFINITY
    let first = Number.POSITIVE_INFINITY
    let c = await setup()
    for (let n = 0; n < 3; n++) {
      c = await setup()
      const t0 = performance.now()
      const res = await c.call('POST', '/_ob/schemas', ask)
      registration = Math.min(registration, performance.now() - t0)
      expect(res.status, await res.clone().text()).toBe(201)
      const command = { ...action.steps[0], command: 'dig TXT _cf-custom-hostname.receipts.example.com' }
      const item = { ...action, steps: [action.steps[0], command] }
      const t1 = performance.now()
      const posted = await c.call('POST', '/messages', { channel: 'x', text: block('bb.ask@1', item) })
      first = Math.min(first, performance.now() - t1)
      expect(posted.status, await posted.clone().text()).toBe(201)
    }
    expect(registration).toBeLessThan(10)
    expect(first).toBeLessThan(10)
    console.log(
      `bb.ask@1 cold: registration ${registration.toFixed(0)} ms, first post ${first.toFixed(0)} ms`,
    )

    // One wording per alternative of VAGUE, in `do`, and what must still pass.
    const step = (text: string) => ({ ...action, steps: [{ ...action.steps[0], do: text }] })
    for (const vague of [
      'Open it and see the report',
      'Copy it from the notes file',
      'Use the key in the thread',
      'Deploy it as agreed',
      'Put it in the usual place',
      'Put the key somewhere.',
      'Store the key somewhere safe',
      'Fix the TODO now',
      'Set etc. as needed',
      'Open <path> now',
      'Wait for it...',
      'Wait for it…',
    ]) {
      const error = await errorOf(
        await c.call('POST', '/messages', { channel: 'x', text: block('bb.ask@1', step(vague)) }),
      )
      expect(error, vague).toMatchObject({ code: 'invalid_block', path: 'steps[0].do' })
    }
    for (const plain of ['Open todo.md in the editor', 'Edit /etc/hosts as root', 'See the record list']) {
      const res = await c.call('POST', '/messages', { channel: 'x', text: block('bb.ask@1', step(plain)) })
      expect(res.status, `${plain}: ${await res.clone().text()}`).toBe(201)
    }
  })

  it("builds each of bb.ask@1's automata cold on 10,000 characters in well under 10 ms", () => {
    const noise = (n: number, alphabet: string) => {
      let text = ''
      let x = 12345
      for (let i = 0; i < n; i++) {
        x = (x * 1103515245 + 12345) & 0x7fffffff
        text += alphabet[(x >>> 16) % alphabet.length]
      }
      return text
    }
    const parts = [
      ...new Set(takePatterns(ask.schema).patterns.flatMap((p) => alternatives(p.source as string))),
    ]
    // Warm re2js's code first, as any earlier write would.
    compile('q.{0,20}z').test(noise(9_999, 'qa'))
    const times: string[] = []
    let total = 0
    for (const part of parts) {
      // Text made of the part's own letters, spaces and punctuation, so its automaton walks far.
      const letters = [
        ...new Set(
          part
            .toLowerCase()
            .replace(/\\./g, '')
            .replace(/[^a-z]/g, ''),
        ),
      ].join('')
      const text = noise(9_999, `${letters}${letters.toUpperCase()}   .!?\n/-<>`)
      // The clock ticks in whole ms: 20 fresh compiles, each built cold, averaged.
      const t0 = performance.now()
      for (let n = 0; n < 20; n++) compile(part).test(text)
      const cold = (performance.now() - t0) / 20
      total += cold
      expect(cold, part).toBeLessThan(5)
      times.push(`${isLiteral(compile(part)) ? 'literal ' : ''}${part.slice(0, 32)} ${cold.toFixed(2)}`)
    }
    expect(total).toBeLessThan(10)
    console.log(`bb.ask@1 cold per piece in ms: ${times.join('; ')}; all ${total.toFixed(2)}`)
  })

  it('checks the worst bb.ask@1 blocks a message holds well under budget', async () => {
    const c = await setup()
    await c.post('/_ob/schemas', ask)
    // Long runs with and without spaces in the 4,000-character command, the longest field.
    const runs = ['a'.repeat(3990), 'a '.repeat(1995), '/x'.repeat(1995), '. a'.repeat(1330)]
    const why = 'a. b. c! d? '.repeat(40).slice(0, 479)
    let worst = 0
    for (const command of runs) {
      const item = { ...action, why: decision.why, steps: [{ ...action.steps[0], command: `${command}...` }] }
      const t0 = performance.now()
      const res = await c.call('POST', '/messages', { channel: 'x', text: block('bb.ask@1', item) })
      worst = Math.max(worst, performance.now() - t0)
      expect(res.status).toBe(400)
    }
    const t0 = performance.now()
    await c.call('POST', '/messages', { channel: 'x', text: block('bb.ask@1', { ...decision, why }) })
    worst = Math.max(worst, performance.now() - t0)
    console.log(`bb.ask@1 worst write: ${worst.toFixed(1)} ms`)
    expect(worst).toBeLessThan(50)
  })
})
