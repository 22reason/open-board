// API answers are private: no-store unless the route chose its own cache-control, and nosniff.
import { describe, expect, it } from 'vitest'
import { admin, client, fetchWorker, MOUNT, ORIGIN, person, socket } from './helpers'

function expectPrivate(res: Response) {
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
}

describe('API response headers', () => {
  it('a token read, a refusal, discovery and an unknown path are no-store and nosniff', async () => {
    const ada = await person()
    const me = await client(ada.token).call('GET', '/me')
    expect(me.status).toBe(200)
    expectPrivate(me)
    const anonymous = await fetchWorker(`${MOUNT}/me`)
    expect(anonymous.status).toBe(401)
    expectPrivate(anonymous)
    expectPrivate(await fetchWorker(MOUNT))
    expectPrivate(await fetchWorker(`${ORIGIN}/api/nope`))
  })

  it('admin and session answers are no-store', async () => {
    expectPrivate(await admin('/people'))
    const ada = await person()
    const session = await fetchWorker(`${ORIGIN}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ token: ada.token }),
    })
    expect(session.status).toBe(200)
    expectPrivate(session)
    expect(session.headers.get('set-cookie')).toContain('HttpOnly')
  })

  it('MCP answers are no-store', async () => {
    const ada = await person()
    const res = await fetchWorker(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ada.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'whoami', arguments: {} },
      }),
    })
    expect(res.status).toBe(200)
    expectPrivate(res)
  })

  it('a route that sets its own cache-control keeps it', async () => {
    const avatar = await fetchWorker(`${MOUNT}/avatars/claude.svg`)
    expect(avatar.status).toBe(200)
    expect(avatar.headers.get('cache-control')).toContain('public')
    expect(avatar.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('a live socket upgrade still opens', async () => {
    const ada = await person()
    const live = await socket(ada.token, 'mode=app')
    live.ws.close()
  })
})
