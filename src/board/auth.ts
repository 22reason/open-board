/**
 * Request -> Caller. Runs in the board's DO, once per request, before any SQL.
 *
 * Credentials, first match wins:
 *   1. `authorization: Bearer ob_…`          a token minted by the Directory (vb, SDK, MCP, CI)
 *   2. cookie `ob_session=ob_…`               the same token, set HttpOnly by POST /api/auth/session (SPA).
 *                                             A cookie-carried write or upgrade must have a same-origin Origin (CSRF).
 *   3. `cf-access-jwt-assertion`              only when ACCESS_TEAM_DOMAIN + ACCESS_AUD are set: verified
 *                                             against the team's JWKS, email -> the person the Directory binds
 * None: 401 unauthorized. Unknown/revoked/expired: 401.
 *
 * Token lookups hit the Directory DO only on a cache miss: SHA-256(token) -> Principal, kept
 * 60 s. Revoking a token makes the Directory call `forget(hash)` on every board, which also
 * closes that token's live sockets, so revocation is immediate in practice and bounded by 60 s.
 */

import { HttpError } from '../protocol/wire'
import { type Access, type Can, compileCan, parseCanHeader } from './access'

export type PrincipalKind = 'person' | 'deployment' | 'workflow'

/** `ob:user:<handle>` for people, `ob:bot:<handle>` for everything else. A scheme no sync could claim. */
export type PrincipalId = `ob:${'user' | 'bot'}:${string}`

/** `principal` or `principal+profile` (profile lowercased; the spelling sent is the actor's name). */
export type ActorId = PrincipalId | `${PrincipalId}+${string}`

export interface Principal {
  id: PrincipalId
  kind: PrincipalKind
  handle: string
  name: string
  can: Can | null // null: everything
  expiresAt: number | null // the token's
}

/** Who a write is attributed to. Built from the principal and x-board-profile; nothing else. */
export interface Actor {
  id: ActorId
  principal: PrincipalId
  profile: string | null // lowercased profile name
  kind: 'person' | 'agent' | 'deployment' | 'workflow'
  handle: string // 'ada' or 'ada/claude'
  name: string // 'ada' or 'Claude' as sent
  avatar: string | null // from the profile header's avatar param, or a built-in one
  via: { name: string; environment: null } | null
}

export interface Caller {
  principal: Principal
  actor: Actor
  /** principal.can ∩ x-board-can. */
  access: Access
  /** x-board-can was sent. Narrowed callers can't touch watchers or sync's records (403). */
  narrowed: boolean
  /** As a profile, a caller owns only that profile's writes; as itself, all of its principal's. */
  asProfile: boolean
  /** SHA-256 of the credential, so `forget` can find live sockets opened with it. */
  credential: string
  /**
   * The same hash when the credential is a token (a bearer token or the session cookie holding
   * one), so a schedule can end with the token that made it. null for an Access session.
   */
  token: string | null
}

export interface DirectoryLookup {
  resolveToken(hash: string): Promise<Principal | null>
  resolveAccessEmail(email: string): Promise<Principal | null>
}

export const CACHE_MS = 60_000
export const SESSION_COOKIE = 'ob_session'

/** Profiles with a built-in avatar at `<mount>/avatars/<name>`. */
export const BUILT_IN_AVATARS = ['fx', 'claude', 'codex', 'grok', 'pi'] as const

/** Hash -> principal, kept CACHE_MS. The board DO keeps it in SQLite so it survives hibernation. */
export interface TokenCache {
  get(hash: string, now: number): Principal | null
  set(hash: string, principal: Principal, until: number): void
  delete(hash: string): void
  /** Every credential that resolved to this principal: tokens and Access sessions alike. */
  deletePrincipal(id: string): void
}

export class MemoryTokenCache implements TokenCache {
  private rows = new Map<string, { principal: Principal; until: number }>()
  get(hash: string, now: number): Principal | null {
    const row = this.rows.get(hash)
    if (!row || row.until <= now) return null
    return row.principal
  }
  set(hash: string, principal: Principal, until: number): void {
    this.rows.set(hash, { principal, until })
  }
  delete(hash: string): void {
    this.rows.delete(hash)
  }
  deletePrincipal(id: string): void {
    for (const [hash, row] of this.rows) if (row.principal.id === id) this.rows.delete(hash)
  }
}

export class Authenticator {
  private jwks: JwksCache | null = null

  constructor(
    private directory: DirectoryLookup,
    private env: { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string },
    private cache: TokenCache = new MemoryTokenCache(),
    private now: () => number = Date.now,
  ) {}

  /**
   * Throws HttpError: 401 unauthorized, 400 invalid_profile, 400 invalid_scope, 403 forbidden
   * (cookie write from another origin). Ignores x-board-avatar, -session, -handle and -name.
   */
  async authenticate(request: Request, mountUrl: string): Promise<Caller> {
    const h = request.headers
    const bearer = /^Bearer\s+(\S+)$/i.exec(h.get('authorization') ?? '')?.[1] ?? null
    const cookie = bearer ? null : readCookie(h.get('cookie'), SESSION_COOKIE)
    // A session cookie and an Access JWT both ride on cookies the browser sends cross-site
    // (Access's CF_Authorization defaults to SameSite=None), so both get the same-origin check.
    const fromBrowser = cookie !== null || (bearer === null && h.has('cf-access-jwt-assertion'))
    if (fromBrowser) {
      const upgrade = (h.get('upgrade') ?? '').toLowerCase() === 'websocket'
      // The Worker's own relay opens sockets for plain GETs (x-ob-held); a browser's upgrade isn't one.
      if ((request.method !== 'GET' && request.method !== 'HEAD') || (upgrade && !h.has('x-ob-held'))) {
        const origin = h.get('origin')
        if (!origin || origin !== new URL(mountUrl).origin) {
          throw new HttpError(403, 'forbidden', 'a browser session write needs a same-origin Origin header')
        }
      }
    }
    const token = bearer ?? cookie
    let principal: Principal | null = null
    let credential: string
    if (token) {
      credential = await sha256Hex(token)
      principal = await this.principalFor(credential)
    } else {
      const jwt = h.get('cf-access-jwt-assertion')
      if (!jwt || !this.env.ACCESS_TEAM_DOMAIN || !this.env.ACCESS_AUD) {
        throw new HttpError(401, 'unauthorized', 'send authorization: Bearer <token>')
      }
      credential = await sha256Hex(jwt)
      principal = this.cache.get(credential, this.now())
      if (!principal) {
        this.jwks ??= new JwksCache(this.env.ACCESS_TEAM_DOMAIN)
        const claims = await verifyAccessJwt(jwt, this.env, (kid) => this.jwks!.key(kid), this.now())
        principal = claims ? await this.directory.resolveAccessEmail(claims.email) : null
        if (principal && claims) {
          principal = { ...principal, expiresAt: claims.exp * 1000 }
          this.cache.set(credential, principal, Math.min(this.now() + CACHE_MS, claims.exp * 1000))
        }
      }
    }
    if (!principal || (principal.expiresAt !== null && principal.expiresAt <= this.now())) {
      throw new HttpError(401, 'unauthorized', 'this token is unknown, revoked, or expired')
    }
    const profile = parseProfileHeader(h.get('x-board-profile'))
    if (h.has('x-board-scope')) {
      throw new HttpError(
        400,
        'invalid_scope',
        'x-board-scope is gone: send x-board-can, as in dev/=read,post',
      )
    }
    const scope = h.get('x-board-can')
    let access = compileCan(principal.can ?? 'all')
    if (scope !== null) access = access.narrow(compileCan(parseCanHeader(scope)))
    return {
      principal,
      actor: actorFor(principal, profile, mountUrl),
      access,
      narrowed: scope !== null,
      asProfile: profile !== null,
      credential,
      token: token ? credential : null,
    }
  }

  /** Called by the Directory on revoke/disable, through the BoardDO RPC. */
  forget(hash: string): void {
    this.cache.delete(hash)
  }

  /** Called by the Directory when a principal is disabled or its access changes. */
  forgetPrincipal(id: string): void {
    this.cache.deletePrincipal(id)
  }

  private async principalFor(hash: string): Promise<Principal | null> {
    const cached = this.cache.get(hash, this.now())
    if (cached) return cached
    const principal = await this.directory.resolveToken(hash)
    if (principal) this.cache.set(hash, principal, this.now() + CACHE_MS)
    return principal
  }
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null
  }
  return null
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const PROFILE_NAME = /^[A-Za-z][A-Za-z0-9-]{0,31}$/

/**
 * RFC 8941 Item: a token or string naming the profile (letter, then up to 31 letters, digits,
 * hyphens), optional `avatar` parameter, a string with an https URL (http only on localhost).
 * `fixer; avatar="https://example.com/fixer.png"`. Malformed: HttpError(400, 'invalid_profile').
 */
export function parseProfileHeader(value: string | null): { name: string; avatar: string | null } | null {
  if (value === null) return null
  const bad = (why: string) =>
    new HttpError(
      400,
      'invalid_profile',
      `x-board-profile: ${why}. Write a name, a letter then up to 31 letters, numbers, or hyphens, with an optional avatar: fixer; avatar="https://example.com/fixer.png"`,
    )
  const s = value.trim()
  let i = 0
  const parseString = (): string => {
    // s[i] === '"'
    i++
    let out = ''
    while (i < s.length) {
      const c = s[i]!
      if (c === '\\') {
        const next = s[i + 1]
        if (next !== '"' && next !== '\\') throw bad('a string has a bad escape')
        out += next
        i += 2
        continue
      }
      if (c === '"') {
        i++
        return out
      }
      const code = c.charCodeAt(0)
      if (code < 0x20 || code > 0x7e) throw bad('a string has a character it can not hold')
      out += c
      i++
    }
    throw bad('a string is not closed')
  }
  const parseToken = (): string => {
    const m = /^[A-Za-z*][A-Za-z0-9!#$%&'*+.^_`|~:/-]*/.exec(s.slice(i))
    if (!m) throw bad('expected a name')
    i += m[0].length
    return m[0]
  }
  const name = s[i] === '"' ? parseString() : parseToken()
  if (!PROFILE_NAME.test(name)) throw bad(`${JSON.stringify(name)} is not a profile name`)
  let avatar: string | null = null
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === '\t') i++
    if (i >= s.length) break
    if (s[i] !== ';') throw bad('expected ; before a parameter')
    i++
    while (s[i] === ' ') i++
    const key = /^[a-z*][a-z0-9_.*-]*/.exec(s.slice(i))?.[0]
    if (!key) throw bad('expected a parameter name')
    i += key.length
    let val: string | boolean = true
    let quoted = false
    if (s[i] === '=') {
      i++
      quoted = s[i] === '"'
      if (quoted) val = parseString()
      else {
        const m = /^[^;\s]+/.exec(s.slice(i))
        if (!m) throw bad(`parameter ${key} has no value`)
        i += m[0].length
        val = m[0]
      }
    }
    if (key === 'avatar') {
      if (typeof val !== 'string' || !quoted) throw bad('avatar must be a quoted string')
      avatar = checkAvatar(val, bad)
    }
  }
  return { name, avatar }
}

function checkAvatar(value: string, bad: (why: string) => HttpError): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw bad('avatar is not a URL')
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw bad('avatar must be an https URL')
  }
  return value
}

export function actorFor(
  principal: Principal,
  profile: { name: string; avatar: string | null } | null,
  mountUrl: string,
): Actor {
  if (!profile) {
    return {
      id: principal.id,
      principal: principal.id,
      profile: null,
      kind: principal.kind,
      handle: principal.handle,
      name: principal.name,
      avatar: null,
      via: null,
    }
  }
  const lower = profile.name.toLowerCase()
  const builtIn = (BUILT_IN_AVATARS as readonly string[]).includes(lower)
    ? `${mountUrl}/avatars/${lower}`
    : null
  return {
    id: `${principal.id}+${lower}`,
    principal: principal.id,
    profile: lower,
    kind: 'agent',
    handle: `${principal.handle}/${lower}`,
    name: profile.name,
    avatar: profile.avatar ?? builtIn,
    via: { name: principal.handle, environment: null },
  }
}

// ---------------------------------------------------------------- Cloudflare Access

function b64urlBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function teamOrigin(domain: string): string {
  const d = domain.trim().replace(/\/+$/, '')
  return d.startsWith('https://') ? d : `https://${d}`
}

/**
 * A Cloudflare Access JWT: RS256, signed by a key in the team's JWKS, `aud` holding ACCESS_AUD,
 * `iss` the team domain, unexpired. Returns its email, or null when anything is off.
 */
export async function verifyAccessJwt(
  jwt: string,
  env: { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string },
  keyFor: (kid: string) => Promise<CryptoKey | null>,
  now: number,
): Promise<{ email: string; exp: number } | null> {
  const parts = jwt.split('.')
  if (parts.length !== 3) return null
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0]!)))
    const claims = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1]!)))
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null
    const key = await keyFor(header.kid)
    if (!key) return null
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      b64urlBytes(parts[2]!),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    )
    if (!ok) return null
    const aud: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!aud.includes(env.ACCESS_AUD)) return null
    if (claims.iss !== teamOrigin(env.ACCESS_TEAM_DOMAIN)) return null
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) return null
    if (typeof claims.nbf === 'number' && claims.nbf * 1000 > now + 60_000) return null
    if (typeof claims.email !== 'string' || !claims.email) return null
    return { email: claims.email.toLowerCase(), exp: claims.exp }
  } catch {
    return null
  }
}

/** The team's signing keys, fetched once an hour, or again for a kid it hasn't seen. */
class JwksCache {
  private keys = new Map<string, CryptoKey>()
  private fetchedAt = 0

  constructor(private domain: string) {}

  async key(kid: string): Promise<CryptoKey | null> {
    if (!this.keys.has(kid) || Date.now() - this.fetchedAt > 3_600_000) await this.refresh()
    return this.keys.get(kid) ?? null
  }

  private async refresh(): Promise<void> {
    if (Date.now() - this.fetchedAt < 10_000) return
    this.fetchedAt = Date.now()
    const res = await fetch(`${teamOrigin(this.domain)}/cdn-cgi/access/certs`)
    if (!res.ok) return
    const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] }
    const next = new Map<string, CryptoKey>()
    for (const jwk of body.keys ?? []) {
      if (!jwk.kid || jwk.kty !== 'RSA') continue
      next.set(
        jwk.kid,
        await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [
          'verify',
        ]),
      )
    }
    this.keys = next
  }
}
