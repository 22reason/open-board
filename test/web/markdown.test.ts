import { beforeEach, describe, expect, it } from 'vitest'
import {
  fallbackHandle,
  renderMarkdown,
  setMentionContext,
  snippet,
  toEditable,
} from '../../web/src/markdown'

const handles: Record<string, string> = {
  'ob:user:ada': 'ada',
  'ob:user:ada+fx': 'ada/fx',
  'ob:user:bob': 'bob',
}

beforeEach(() => {
  setMentionContext({
    handleOf: (id) => handles[id],
    idOfHandle: (h) => Object.entries(handles).find(([, x]) => x === h)?.[0],
    me: 'ob:user:ada',
  })
})

describe('markdown', () => {
  it('renders GitHub-flavored Markdown', () => {
    const html = renderMarkdown('hello **bold**\n\n- a\n- b\n\n`x`')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<li>a</li>')
    expect(html).toContain('<code>x</code>')
  })

  it('renders stored mentions as handles, mine marked', () => {
    const html = renderMarkdown('cc @[ob:user:bob] and @[ob:user:ada]')
    expect(html).toContain('<span class="mention" title="ob:user:bob">@bob</span>')
    expect(html).toContain('<span class="mention me" title="ob:user:ada">@ada</span>')
  })

  it('falls back to the principal tail and profile for an actor it has not seen', () => {
    expect(renderMarkdown('@[ob:user:zed+claude]')).toContain('@zed/claude')
    expect(fallbackHandle('ob:bot:ci')).toBe('ci')
  })

  it('leaves mentions inside code as written', () => {
    const html = renderMarkdown('`@[ob:user:bob]`\n\n```\n@[ob:user:bob]\n```')
    expect(html).not.toContain('class="mention"')
    expect(html).toContain('@[ob:user:bob]')
  })

  it('resolves typed @handles only for pending posts', () => {
    expect(renderMarkdown('hi @bob')).not.toContain('mention')
    expect(renderMarkdown('hi @bob', { handles: true })).toContain('@bob</span>')
    expect(renderMarkdown('hi @nobody', { handles: true })).not.toContain('mention')
  })

  it('strips scripts, handlers and javascript: links', () => {
    const html = renderMarkdown(
      '<script>alert(1)</script><img src=x onerror="alert(1)"> [x](javascript:alert(1)) <a href="https://e.x" onclick="1">ok</a>',
    )
    expect(html).not.toMatch(/<script|onerror|onclick|href="javascript:/i)
    expect(html).toContain('href="https://e.x"')
  })

  it("drops style and the app's own classes, so a message cannot cover the page", () => {
    const html = renderMarkdown(
      '<div style="position:fixed;inset:0;z-index:9999" class="scrim palette">fake login</div>\n\nand @[ob:user:bob]',
    )
    expect(html).not.toContain('style=')
    expect(html).not.toContain('scrim')
    expect(html).not.toContain('palette')
    expect(html).toContain('class="mention"')
  })

  it("keeps a code block's language class", () => {
    expect(renderMarkdown('```ts\nconst a = 1\n```')).toContain('class="language-ts"')
  })

  it('drops javascript: hrefs from Markdown links', () => {
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('javascript:')
  })

  it('opens links in a new tab without an opener', () => {
    const html = renderMarkdown('see https://example.com')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  it('makes one plain line for list rows', () => {
    expect(snippet('# Title **bold**\nmore')).toBe('Title bold')
    expect(snippet('ping @[ob:user:bob] see [docs](https://x.y)')).toBe('ping @bob see docs')
    expect(snippet('```\ncode\n```\nafter')).toBe('after')
  })

  it('turns stored mentions back into typed handles for editing', () => {
    expect(toEditable('hi @[ob:user:bob] and @[ob:user:who]')).toBe('hi @bob and @[ob:user:who]')
  })
})
