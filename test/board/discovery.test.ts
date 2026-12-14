import { exports } from 'cloudflare:workers'
import { expect, it } from 'vitest'

it('answers discovery without a token', async () => {
  const res = await exports.default.fetch('https://b.example/api/board')
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({
    url: 'https://b.example/api/board',
    audience: 'https://b.example/api/board',
    sync: [],
  })
})

it('answers a JSON 404 for an unknown /api path instead of the SPA', async () => {
  const res = await exports.default.fetch('https://b.example/api/nope')
  expect(res.status).toBe(404)
  expect(await res.json()).toMatchObject({ error: { code: 'not_found' } })
})

it('answers a JSON 404 to OAuth discovery probes from MCP clients', async () => {
  const res = await exports.default.fetch('https://b.example/.well-known/oauth-protected-resource/mcp')
  expect(res.status).toBe(404)
  expect(res.headers.get('content-type')).toContain('application/json')
})
