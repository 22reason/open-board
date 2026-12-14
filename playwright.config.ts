// Playwright e2e against `wrangler dev`: the real Worker, Durable Objects and static assets, with
// the optional FILES bucket on miniflare's local R2 (wrangler.r2.jsonc, generated), so `vb --attach`
// can send files over 4 MB. Without R2 the board is covered by vitest and `pnpm conformance`.
// `pnpm e2e` builds the UI first. Each spec mints its own people through /api/admin with the
// throwaway ADMIN_SECRET below, and posts in its own channel, so specs run in parallel.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig, devices } from '@playwright/test'
import { writeR2Config } from './scripts/wrangler-r2.mjs'

export const E2E_PORT = Number(process.env.E2E_PORT ?? 8791)
export const E2E_ADMIN_SECRET = process.env.E2E_ADMIN_SECRET ?? 'e2e-admin-secret'
// The runner loads this file first and makes the state dir; workers inherit it through the env.
// Only the process that made it removes it, after Playwright has stopped wrangler dev.
let state = process.env.E2E_STATE_DIR
if (!state) {
  const dir = mkdtempSync(join(tmpdir(), 'open-board-e2e-'))
  state = dir
  process.env.E2E_STATE_DIR = dir
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
}

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: true,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${E2E_PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `node_modules/.bin/wrangler dev --config ${writeR2Config()} --port ${E2E_PORT} --persist-to ${join(state, 'wrangler')} --var ADMIN_SECRET:${E2E_ADMIN_SECRET} --log-level warn`,
    url: `http://127.0.0.1:${E2E_PORT}/api/board`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
})
