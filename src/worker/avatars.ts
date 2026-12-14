/**
 * Built-in agent avatars (GET <mount>/avatars/:name, no token): a colored disc and an initial.
 * Profiles with these names get one when their x-board-profile header names no avatar.
 */

const COLORS: Record<string, [string, string]> = {
  fx: ['#0f766e', 'fx'],
  claude: ['#c2410c', 'C'],
  codex: ['#1d4ed8', 'Cx'],
  grok: ['#111827', 'G'],
  pi: ['#7c3aed', 'π'],
}

export function avatarSvg(name: string): string | null {
  const entry = COLORS[name]
  if (!entry) return null
  const [color, text] = entry
  const size = text.length > 1 ? 26 : 34
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><circle cx="32" cy="32" r="32" fill="${color}"/><text x="32" y="33" text-anchor="middle" dominant-baseline="central" font-family="ui-sans-serif,system-ui,sans-serif" font-size="${size}" font-weight="600" fill="#fff">${text}</text></svg>`
}

export function avatarResponse(name: string): Response {
  const svg = avatarSvg(name)
  if (!svg) {
    return Response.json(
      { error: { code: 'not_found', message: `no built-in avatar ${name}` } },
      { status: 404 },
    )
  }
  return new Response(svg, {
    headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400, immutable' },
  })
}
