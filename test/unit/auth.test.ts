import { describe, expect, it } from 'vitest'
import {
  Authenticator,
  actorFor,
  type DirectoryLookup,
  MemoryTokenCache,
  type Principal,
  parseProfileHeader,
  sha256Hex,
  verifyAccessJwt,
} from '../../src/board/auth'
import { HttpError } from '../../src/protocol/wire'

const MOUNT = 'https://b.example/api/board'
const ada: Principal = {
  id: 'ob:user:ada',
  kind: 'person',
  handle: 'ada',
  name: 'Ada',
  can: null,
  expiresAt: null,
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p
    return 'ok'
  } catch (e) {
    return e instanceof HttpError ? `${e.status} ${e.code}` : String(e)
  }
}

describe('parseProfileHeader', () => {
  it('reads a token or a string, with an avatar parameter', () => {
    expect(parseProfileHeader(null)).toBeNull()
    expect(parseProfileHeader('fixer')).toEqual({ name: 'fixer', avatar: null })
    expect(parseProfileHeader('"Claude"')).toEqual({ name: 'Claude', avatar: null })
    expect(parseProfileHeader('fixer; avatar="https://example.com/f.png"')).toEqual({
      name: 'fixer',
      avatar: 'https://example.com/f.png',
    })
    expect(parseProfileHeader('fx;avatar="http://localhost:3000/a.png";x=1')?.avatar).toBe(
      'http://localhost:3000/a.png',
    )
  })

  it('answers 400 invalid_profile for what is no profile', async () => {
    const bad = [
      '',
      '1abc',
      'a'.repeat(33),
      'fx; avatar="http://example.com/a.png"',
      'fx; avatar=https',
      'fx junk',
      '"unclosed',
    ]
    for (const value of bad) {
      expect(await codeOf(Promise.resolve().then(() => parseProfileHeader(value)))).toBe(
        '400 invalid_profile',
      )
    }
  })
})

describe('actorFor', () => {
  it('is the principal without a profile, and principal+profile with one', () => {
    expect(actorFor(ada, null, MOUNT)).toMatchObject({
      id: 'ob:user:ada',
      kind: 'person',
      handle: 'ada',
      via: null,
    })
    expect(actorFor(ada, { name: 'Claude', avatar: null }, MOUNT)).toEqual({
      id: 'ob:user:ada+claude',
      principal: 'ob:user:ada',
      profile: 'claude',
      kind: 'agent',
      handle: 'ada/claude',
      name: 'Claude',
      avatar: `${MOUNT}/avatars/claude`,
      via: { name: 'ada', environment: null },
    })
    expect(actorFor(ada, { name: 'helper', avatar: null }, MOUNT).avatar).toBeNull()
  })
})

describe('Authenticator', () => {
  const setup = (principal: Principal | null = ada) => {
    let lookups = 0
    let now = 1_000_000
    const directory: DirectoryLookup = {
      resolveToken: async () => {
        lookups++
        return principal
      },
      resolveAccessEmail: async () => null,
    }
    const auth = new Authenticator(
      directory,
      { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' },
      new MemoryTokenCache(),
      () => now,
    )
    return {
      auth,
      lookups: () => lookups,
      tick: (ms: number) => {
        now += ms
      },
    }
  }
  const req = (headers: Record<string, string>, method = 'GET') =>
    new Request('https://board/me', { method, headers })

  it('caches a token for 60 s, and forgets it on demand', async () => {
    const { auth, lookups, tick } = setup()
    const r = () => req({ authorization: 'Bearer ob_x' })
    expect((await auth.authenticate(r(), MOUNT)).principal.id).toBe('ob:user:ada')
    await auth.authenticate(r(), MOUNT)
    expect(lookups()).toBe(1)
    tick(61_000)
    await auth.authenticate(r(), MOUNT)
    expect(lookups()).toBe(2)
    auth.forget(await sha256Hex('ob_x'))
    await auth.authenticate(r(), MOUNT)
    expect(lookups()).toBe(3)
  })

  it('holds Access-authenticated writes and browser upgrades to the same origin', async () => {
    const cache = new MemoryTokenCache()
    const jwt = 'header.payload.signature'
    cache.set(await sha256Hex(jwt), ada, 2_000_000)
    const auth = new Authenticator(
      { resolveToken: async () => null, resolveAccessEmail: async () => null },
      { ACCESS_TEAM_DOMAIN: 'team.example', ACCESS_AUD: 'aud' },
      cache,
      () => 1_000_000,
    )
    const access = (method: string, extra: Record<string, string> = {}) =>
      auth.authenticate(req({ 'cf-access-jwt-assertion': jwt, ...extra }, method), MOUNT)
    expect((await access('GET')).principal.id).toBe('ob:user:ada')
    expect(await codeOf(access('POST', { origin: 'https://evil.example' }))).toBe('403 forbidden')
    expect(await codeOf(access('POST'))).toBe('403 forbidden')
    expect(await codeOf(access('GET', { upgrade: 'websocket', origin: 'https://evil.example' }))).toBe(
      '403 forbidden',
    )
    expect((await access('POST', { origin: new URL(MOUNT).origin })).principal.id).toBe('ob:user:ada')
    expect((await access('GET', { upgrade: 'websocket', 'x-ob-held': '1' })).principal.id).toBe('ob:user:ada')
  })

  it('refuses no token, an unknown one, and an expired one', async () => {
    expect(await codeOf(setup().auth.authenticate(req({}), MOUNT))).toBe('401 unauthorized')
    expect(await codeOf(setup(null).auth.authenticate(req({ authorization: 'Bearer ob_y' }), MOUNT))).toBe(
      '401 unauthorized',
    )
    const expired = setup({ ...ada, expiresAt: 5 })
    expect(await codeOf(expired.auth.authenticate(req({ authorization: 'Bearer ob_y' }), MOUNT))).toBe(
      '401 unauthorized',
    )
  })

  it('narrows with x-board-can, refuses x-board-scope, and ignores x-board-avatar', async () => {
    const { auth } = setup()
    const caller = await auth.authenticate(
      req({ authorization: 'Bearer ob_x', 'x-board-can': 'dev=read', 'x-board-avatar': 'https://e.x/a.png' }),
      MOUNT,
    )
    expect(caller.narrowed).toBe(true)
    expect(caller.access.summary()).toEqual({ dev: ['read'] })
    expect(caller.actor.avatar).toBeNull()
    expect(
      await codeOf(auth.authenticate(req({ authorization: 'Bearer ob_x', 'x-board-scope': 'x' }), MOUNT)),
    ).toBe('400 invalid_scope')
  })

  it('takes the session cookie, and a cookie write only from its own origin', async () => {
    const { auth } = setup()
    expect((await auth.authenticate(req({ cookie: 'a=b; ob_session=ob_x' }), MOUNT)).principal.id).toBe(
      'ob:user:ada',
    )
    expect(await codeOf(auth.authenticate(req({ cookie: 'ob_session=ob_x' }, 'POST'), MOUNT))).toBe(
      '403 forbidden',
    )
    expect(
      await codeOf(
        auth.authenticate(req({ cookie: 'ob_session=ob_x', origin: 'https://evil.example' }, 'POST'), MOUNT),
      ),
    ).toBe('403 forbidden')
    expect(
      await codeOf(
        auth.authenticate(req({ cookie: 'ob_session=ob_x', origin: 'https://b.example' }, 'POST'), MOUNT),
      ),
    ).toBe('ok')
  })
})

describe('verifyAccessJwt', () => {
  const env = { ACCESS_TEAM_DOMAIN: 'acme.cloudflareaccess.com', ACCESS_AUD: 'aud-123' }
  const b64url = (bytes: Uint8Array | string) => {
    const s = typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes)
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }

  async function keys() {
    const pair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair
    return pair
  }

  async function sign(key: CryptoKey, claims: Record<string, unknown>, kid = 'k1') {
    const head = b64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }))
    const body = b64url(JSON.stringify(claims))
    const sig = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`)),
    )
    return `${head}.${body}.${b64url(sig)}`
  }

  it('takes a token the team signed for this audience, and nothing else', async () => {
    const { privateKey, publicKey } = await keys()
    const other = await keys()
    const now = Date.now()
    const good = {
      aud: ['aud-123'],
      iss: 'https://acme.cloudflareaccess.com',
      email: 'Ada@Acme.com',
      exp: Math.floor(now / 1000) + 600,
    }
    const keyFor = async (kid: string) => (kid === 'k1' ? publicKey : null)
    expect(await verifyAccessJwt(await sign(privateKey, good), env, keyFor, now)).toEqual({
      email: 'ada@acme.com',
      exp: good.exp,
    })
    expect(
      await verifyAccessJwt(await sign(privateKey, { ...good, aud: ['other'] }), env, keyFor, now),
    ).toBeNull()
    expect(
      await verifyAccessJwt(await sign(privateKey, { ...good, iss: 'https://evil' }), env, keyFor, now),
    ).toBeNull()
    expect(
      await verifyAccessJwt(
        await sign(privateKey, { ...good, exp: Math.floor(now / 1000) - 1 }),
        env,
        keyFor,
        now,
      ),
    ).toBeNull()
    expect(await verifyAccessJwt(await sign(other.privateKey, good), env, keyFor, now)).toBeNull()
    expect(await verifyAccessJwt(await sign(privateKey, good, 'k2'), env, keyFor, now)).toBeNull()
    expect(await verifyAccessJwt('not.a.jwt', env, keyFor, now)).toBeNull()
  })
})
