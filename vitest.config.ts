import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { configDefaults, defineConfig } from 'vitest/config'

// Access is on in tests so the Access branch runs. No test reaches a real team: the ones that
// need an Access caller seed the board's token cache.
const bindings = {
  ADMIN_SECRET: 'test-admin',
  ACCESS_TEAM_DOMAIN: 'team.example',
  ACCESS_AUD: 'test-aud',
}

export default defineConfig({
  test: {
    projects: [
      {
        // Worker, Durable Objects and protocol: inside workerd, as deployed without R2.
        plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' }, miniflare: { bindings } })],
        test: {
          name: 'workers',
          include: ['test/**/*.test.ts'],
          exclude: [...configDefaults.exclude, 'test/web/**', 'test/r2/**'],
        },
      },
      {
        // The same Worker with the optional FILES bucket (miniflare's local R2). The attachment
        // tests run here too, so small files behave the same in both modes.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              bindings: {
                ...bindings,
                UPLOAD_SECRET: 'test-upload',
                MAX_UPLOAD_BYTES: String(12 * 1024 * 1024),
              },
              r2Buckets: ['FILES'],
            },
          }),
        ],
        test: {
          name: 'workers-r2',
          include: ['test/r2/**/*.test.ts', 'test/board/files.test.ts'],
        },
      },
      {
        // The SPA: store, keys, Markdown, and components rendered into jsdom.
        oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
        test: {
          name: 'web',
          include: ['test/web/**/*.test.ts'],
          environment: 'jsdom',
        },
      },
    ],
  },
})
