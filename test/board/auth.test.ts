import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../../src/board/auth'
import type { BoardDO } from '../../src/board/do'
import { admin, client, fetchWorker, MOUNT, ORIGIN, person, refusal, socket, unique } from './helpers'

describe('tokens', () => {
  it('refuses a missing or unknown token, and a revoked one at once', async () => {
    expect(await refusal(await fetchWorker(`${MOUNT}/me`))).toEqual([401, 'unauthorized'])
    expect(await refusal(await client('ob_nope').call('GET', '/me'))).toEqual([401, 'unauthorized'])
    const { token, tokenId } = await person()
    const c = client(token)
    expect((await c.call('GET', '/me')).status).toBe(200)
    expect(await (await admin(`/tokens/${tokenId}/revoke`, {})).json()).toEqual({ revoked: true })
    expect(await refusal(await c.call('GET', '/me'))).toEqual([401, 'unauthorized'])
  })

  it('refuses everyone of a disabled principal', async () => {
    const p = await person()
    const c = client(p.token)
    expect((await c.call('GET', '/me')).status).toBe(200)
    expect((await admin(`/people/${p.principal.handle}`, { disabled: true })).status).toBe(200)
    expect(await refusal(await c.call('GET', '/me'))).toEqual([401, 'unauthorized'])
  })

  it('keeps admin routes for admins', async () => {
    const plain = await person()
    expect(await refusal(await admin('/people', undefined, plain.token))).toEqual([403, 'forbidden'])
    const boss = await person(unique('boss'), { admin: true })
    expect((await admin('/people', undefined, boss.token)).status).toBe(200)
    expect(await refusal(await admin('/people', undefined, 'wrong'))).toEqual([401, 'unauthorized'])
    expect(await refusal(await admin('/people', { handle: plain.principal.handle }))).toEqual([
      409,
      'handle_taken',
    ])
  })
})

describe('Access sessions', () => {
  it('drops an Access caller and closes its sockets when the principal is disabled', async () => {
    const p = await person()
    const jwt = `${unique('h')}.${unique('p')}.${unique('s')}`
    const stub = env.BOARD.get(env.BOARD.idFromName('board:general'))
    const principal = {
      id: p.principal.id,
      kind: 'person',
      handle: p.principal.handle,
      name: p.principal.handle,
      can: null,
      expiresAt: null,
    }
    const hash = await sha256Hex(jwt)
    await runInDurableObject(stub, async (_do: BoardDO, state) => {
      state.storage.sql.exec(
        'INSERT INTO token_cache (hash, principal, until) VALUES (?, ?, ?)',
        hash,
        JSON.stringify(principal),
        Date.now() + 60_000,
      )
    })
    const viaAccess = { authorization: '', 'cf-access-jwt-assertion': jwt }
    expect((await fetchWorker(`${MOUNT}/me`, { headers: viaAccess })).status).toBe(200)
    const live = await socket('', 'mode=app', viaAccess)
    await live.until((f) => f.length >= 1)
    expect((await admin(`/people/${p.principal.handle}`, { disabled: true })).status).toBe(200)
    await live.until((f) => f.some((x) => x.includes('"revoked"')))
    expect((await fetchWorker(`${MOUNT}/me`, { headers: viaAccess })).status).toBe(401)
  })
})

describe('x-board-can', () => {
  it('narrows what a token can do, never widens it', async () => {
    const p = await person()
    const base = unique('scope')
    const full = client(p.token)
    const { message } = await full.post('/messages', { channel: `${base}/open`, text: 'x' })
    await full.post('/messages', { channel: `${base}/closed`, text: 'hidden' })
    const narrowed = client(p.token, undefined, { 'x-board-can': `${base}/open=read` })
    expect((await narrowed.get('/me')).can).toEqual({ [`${base}/open`]: ['read'] })
    expect((await narrowed.call('GET', `/messages/${message.id}`)).status).toBe(200)
    expect(
      await refusal(await narrowed.call('POST', '/messages', { channel: `${base}/open`, text: 'no' })),
    ).toEqual([403, 'forbidden'])
    const seen = await narrowed.get(`/threads?channel=${base}/`)
    expect(seen.threads.map((t: { message: { channel: string } }) => t.message.channel)).toEqual([
      `${base}/open`,
    ])

    const bot = await person(unique('bot'), { kind: 'deployment', can: { [`${base}/`]: ['read', 'post'] } })
    const widened = client(bot.token, undefined, { 'x-board-can': '*=all' })
    expect(
      await refusal(await widened.call('POST', '/messages', { channel: unique('outside'), text: 'no' })),
    ).toEqual([403, 'forbidden'])
    expect(await refusal(await full.call('GET', '/me', undefined, { 'x-board-can': '=nonsense=' }))).toEqual([
      400,
      'invalid_scope',
    ])
    expect(await refusal(await full.call('GET', '/me', undefined, { 'x-board-scope': 'x' }))).toEqual([
      400,
      'invalid_scope',
    ])
  })
})

describe('x-board-profile', () => {
  it('posts as a profile with its avatar, and refuses a malformed one', async () => {
    const p = await person()
    const c = client(p.token, undefined, {
      'x-board-profile': 'fixer; avatar="https://example.com/fixer.png"',
    })
    const { message } = await c.post('/messages', { channel: unique('prof'), text: 'hi' })
    expect(message.by).toEqual({
      actor: `${p.principal.id}+fixer`,
      principal: p.principal.id,
      profile: 'fixer',
    })
    expect(message.author).toMatchObject({
      handle: `${p.principal.handle}/fixer`,
      kind: 'agent',
      avatar: 'https://example.com/fixer.png',
    })
    expect(await c.get('/me')).toMatchObject({ actor: `${p.principal.id}+fixer`, profile: 'fixer' })
    for (const bad of [
      'Not Valid',
      'x; avatar=unquoted',
      'x; avatar="http://example.com/a.png"',
      'x; avatar="nope"',
    ]) {
      expect(
        await refusal(await client(p.token).call('GET', '/me', undefined, { 'x-board-profile': bad })),
        bad,
      ).toEqual([400, 'invalid_profile'])
    }
  })
})

describe('the session cookie', () => {
  it('signs in with a token, reads with the cookie, and writes only from the same origin', async () => {
    const p = await person()
    const signIn = await fetchWorker(`${ORIGIN}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ token: p.token }),
    })
    expect(signIn.status).toBe(200)
    const set = signIn.headers.get('set-cookie') ?? ''
    expect(set).toMatch(/^ob_session=ob_[^;]+; HttpOnly; Secure; SameSite=Strict; Path=\//)
    const cookie = set.split(';')[0] ?? ''
    expect((await fetchWorker(`${MOUNT}/me`, { headers: { cookie } })).status).toBe(200)
    const write = (origin?: string) =>
      fetchWorker(`${MOUNT}/messages`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', ...(origin ? { origin } : {}) },
        body: JSON.stringify({ channel: unique('cookie'), text: 'x' }),
      })
    expect((await write(ORIGIN)).status).toBe(201)
    expect(await refusal(await write('https://evil.example'))).toEqual([403, 'forbidden'])
    expect(await refusal(await write())).toEqual([403, 'forbidden'])
    const elsewhere = await fetchWorker(`${ORIGIN}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ token: p.token }),
    })
    expect(elsewhere.status).toBe(403)
    const out = await fetchWorker(`${ORIGIN}/api/auth/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN },
    })
    expect(out.headers.get('set-cookie')).toMatch(/^ob_session=; .*Max-Age=0/)
  })
})

describe('named boards', () => {
  it('answers board_not_found until the admin creates the board, then works', async () => {
    const { token } = await person()
    const name = unique('team').toLowerCase()
    const c = client(token, `${ORIGIN}/api/boards/${name}`)
    expect(await refusal(await c.call('GET', '/me'))).toEqual([404, 'board_not_found'])
    const made = await admin('/boards', { name })
    expect(made.status).toBe(201)
    expect(await made.json()).toMatchObject({
      board: name,
      url: `${ORIGIN}/api/boards/${name}`,
      created: true,
    })
    const text = unique('only here')
    await c.post('/messages', { channel: 'general', text })
    const found = async (mount?: string) =>
      (await client(token, mount).get(`/threads?text=${encodeURIComponent(text)}`)).threads.length
    expect(await found(`${ORIGIN}/api/boards/${name}`)).toBe(1)
    expect(await found()).toBe(0)
  })
})
