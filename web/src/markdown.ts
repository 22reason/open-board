/**
 * GitHub-flavored Markdown to sanitized HTML. Mentions are stored as `@[actor-id]` and render as
 * the actor's handle; inside code they stay as written. A pending post still has the `@handle`s
 * the user typed, so `handles: true` renders those the board would resolve the same way.
 */

import DOMPurify from 'dompurify'
import { Marked, type Tokens } from 'marked'

export interface MentionContext {
  /** Handle for an actor ID, or undefined when the board hasn't told us. */
  handleOf(id: string): string | undefined
  /** Actor ID for a handle when exactly one visible actor has it. */
  idOfHandle?(handle: string): string | undefined
  me?: string
}

let ctx: MentionContext = { handleOf: () => undefined }
let allowHandles = false

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** Shown for an actor the board hasn't listed: the profile or the last segment of the principal. */
export function fallbackHandle(id: string): string {
  const [principal, profile] = id.split('+')
  const tail = principal!.split(':').at(-1) ?? principal!
  return profile ? `${tail}/${profile}` : tail
}

const mentionHtml = (id: string, handle: string) =>
  `<span class="mention${ctx.me && id === ctx.me ? ' me' : ''}" title="${esc(id)}">@${esc(handle)}</span>`

const md = new Marked({ gfm: true, breaks: true })
md.use({
  extensions: [
    {
      name: 'mention',
      level: 'inline',
      start: (src: string) => {
        const i = src.indexOf('@')
        return i < 0 ? undefined : i
      },
      tokenizer(src: string) {
        const id = /^@\[([^\]\s]{1,256})\]/.exec(src)
        if (id) return { type: 'mention', raw: id[0], id: id[1]! }
        if (!allowHandles || !ctx.idOfHandle) return undefined
        const h = /^@([a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)?)/i.exec(src)
        const who = h && ctx.idOfHandle(h[1]!)
        if (h && who) return { type: 'mention', raw: h[0], id: who }
        return undefined
      },
      renderer(tok: Tokens.Generic) {
        const id = tok.id as string
        return mentionHtml(id, ctx.handleOf(id) ?? fallbackHandle(id))
      },
    },
  ],
})

let hooked = false
function sanitize(html: string): string {
  if (!hooked) {
    hooked = true
    DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName === 'A' && node.getAttribute('href')) {
        node.setAttribute('target', '_blank')
        node.setAttribute('rel', 'noopener noreferrer')
      }
    })
    // Classes from message HTML would reach the app's stylesheet (`scrim` is position: fixed).
    // Keep only the ones this renderer emits and highlighters read.
    DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
      if (data.attrName !== 'class') return
      const keep = data.attrValue
        .split(/\s+/)
        .filter((c) => c === 'mention' || c === 'me' || /^language-[\w-]+$/.test(c))
      if (keep.length) data.attrValue = keep.join(' ')
      else data.keepAttr = false
    })
  }
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target'],
    FORBID_TAGS: ['style', 'form', 'input', 'button'],
    FORBID_ATTR: ['style'],
  })
}

const cache = new Map<string, string>()
let epoch = 0

/** Call when the actor list changes: cached HTML holds handles. */
export function setMentionContext(c: MentionContext) {
  ctx = c
  epoch++
  cache.clear()
}

export function renderMarkdown(text: string, opts: { handles?: boolean } = {}): string {
  const key = `${epoch}:${opts.handles ? 1 : 0}:${text}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  allowHandles = !!opts.handles
  let html: string
  try {
    html = sanitize(md.parse(text, { async: false }) as string)
  } finally {
    allowHandles = false
  }
  if (cache.size > 800) cache.delete(cache.keys().next().value!)
  cache.set(key, html)
  return html
}

/** One line of plain text for list rows: mentions as handles, Markdown marks dropped. */
export function snippet(text: string, max = 180): string {
  const line =
    text
      .replace(/```[\s\S]*?(```|$)/g, ' ')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ''
  return line
    .replace(/@\[([^\]\s]+)\]/g, (_, id: string) => `@${ctx.handleOf(id) ?? fallbackHandle(id)}`)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .slice(0, max)
}

/** For editing: stored mentions back to the `@handle` the user would type. */
export function toEditable(text: string): string {
  return text.replace(/@\[([^\]\s]+)\]/g, (all, id: string) => {
    const h = ctx.handleOf(id)
    return h ? `@${h}` : all
  })
}
