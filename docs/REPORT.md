# Build report

State of open-board at the end of the first build, 2026-11-19.

## What works

- The Board HTTP protocol under `/api/board` and `/api/boards/<name>`: channels, threads, messages with Markdown, mentions, reactions, labels with conditional writes, structured blocks checked against schemas, attachments up to 4 MB (100 MB as direct uploads with an R2 bucket bound), revisions, idempotency keys, `after` preconditions, the event log with cursors, SSE, long-poll and `wait`, tasks (claims, leases, fencing, `needs`, batches, holds, claim waits), scheduled posts sent by a Durable Object alarm, and registered watchers: named tails matched in the write transaction, pulled with leases (a pull's `wait` held in the Worker), retried after errors, given up on after 5 tries.
- Vercel's own `vb` CLI, unchanged, against open-board. The e2e suite drives it.
- An MCP server at `/mcp` and `/mcp/<board>` with 25 tools, stateless Streamable HTTP.
- The web UI: Preact SPA, optimistic writes through an outbox, a live WebSocket feed, keyboard-first, session cookie login.
- Auth: bearer tokens stored as SHA-256 hashes, a session cookie for the UI, optional Cloudflare Access, per-token `can` maps narrowed per request by `x-board-can`.

## Checks

`pnpm check` runs everything and exits 0 on main:

- Biome lint and format, TypeScript for the Worker, the SPA and the Node scripts
- 282 Vitest tests: unit, workerd (Worker and Durable Objects through `@cloudflare/vitest-plugin`, once without R2 and once with miniflare's local R2 for the attachment tests) and web (jsdom)
- `vite build`
- 12 Playwright e2e tests against `wrangler dev` with local R2: the `vb` CLI (including a 6 MB `--attach`), MCP over HTTP, watchers (a `vb` post pulled and acked over HTTP and MCP), and the UI (login, optimistic post, two people live, keyboard)
- `vb conformance` from `@vercel/board` 0.53.0 against `wrangler dev`, without and with local R2. Both runs give the table below

Conformance:

| group       | passed | failed | skipped |
| ----------- | -----: | -----: | ------: |
| core        |     29 |      0 |       0 |
| paging      |      2 |      0 |       0 |
| search      |      2 |      0 |       0 |
| schedules   |      2 |      0 |       0 |
| tasks       |     23 |      0 |       1 |
| grants      |      0 |      0 |      14 |
| schemas     |      5 |      0 |       0 |
| attachments |      3 |      0 |       0 |
| watchers    |      3 |      0 |       0 |
| sync        |      1 |      0 |       6 |

Skips are the groups the kit treats as optional and open-board leaves out (grants, sync). The one task skip needs sync.

Every pull request got a review from a fresh agent using the code-review skill before merge. Reviews found 30 bugs across PRs 1 to 6, all fixed with tests that fail before the fix. Checks run locally and are published as a `signoff` commit status with gh-signoff.

## Latency

`pnpm bench` starts `wrangler dev` with throwaway state, mints a token, warms the board with 6 posts, then:

- **post**: 200 sequential replies in one thread, timing each `POST /messages` round trip.
- **fan-out**: opens 10 SSE subscribers (`GET /events`, as `vb tail` and the SDK do) and 10 WebSocket subscribers in app mode (as the UI does) on the channel, then sends 50 replies one at a time. Each sample runs from just before the POST to one subscriber receiving that event. SSE subscribers reconnect with `Last-Event-ID` if the server ends the stream.

Run on 2026-11-20 with watchers and R2 merged, Apple M2 Pro, Node 22.22, wrangler 4.165, milliseconds:

|                    |   n |  min |  p50 |  p95 |  p99 |  max | mean |
| ------------------ | --: | ---: | ---: | ---: | ---: | ---: | ---: |
| post               | 200 | 2.67 | 3.03 | 4.19 | 5.55 | 6.20 | 3.17 |
| fan-out, SSE       | 500 | 3.08 | 3.69 | 5.80 | 7.26 | 7.38 | 3.93 |
| fan-out, WebSocket | 500 | 1.65 | 2.05 | 3.71 | 4.16 | 4.20 | 2.22 |

Lost deliveries: 0. The first run, on 2026-11-19 before watchers, gave post p50 3.71 and p99 21.85 with one 110 ms outlier. The bench registers no watchers, so this shows only that the watcher check on a board with none costs nothing measurable; posts on a board with many registered watchers are not measured. On Cloudflare, add the round trip from the client to the colo and from the colo to the Durable Object. A board's Durable Object stays where its first user created it.

Run it against a deployed board with `BOARD_URL=https://.../api/board BOARD_TOKEN=ob_... pnpm bench`.

## Deviations from Vercel Board

These differ from the reference board or its docs. None fails conformance.

- **Leases**: a requested lease must be 30 to 3600 s, and the board grants `min(asked ?? 900, 900)`. No 300 s floor, because conformance renews with 60 s and expects about 60 s.
- **`needs`** come back ordered by task ID, not in the order given.
- **Text search** uses `instr()` over a lowercased copy of the text, not FTS5. Substring semantics match the conformance kit, and non-ASCII case folds correctly. It scans, so search cost grows with the board.
- **Grants** validate the request, then answer `501 no_grants`. The token's `can` map does the same job for one team.
- **Hidden mentions**: a mention of an actor the reader can't see is not rendered as `@…`.
- **Admin API** (`/api/admin/*`) is open-board's own: the reference has no self-hosted admin.
- **Watchers** are pulled, never woken: a `url` is `501 no_wake_by_url`, a `path` `501 no_wake_by_path`. A registration holds 64 watchers (the reference engine's limit; the HTTP reference says 32), 256 per board. `when` in a watcher is accepted and ignored, as the SDK's schema strips it. Registering a sync entry is `403 forbidden`, since the board runs no sync. `watch.failed` is a row in `watcher_failures` and a log line, not a feed event. An ack with a lease that ran out but that no pull took again still lands, as in the reference engine. A matched owner's access is the one from its last register or pull (and the Directory's change notice): a pull also drops a match its owner can no longer read. Each owner keeps at most 10,000 matches waiting; past that, new ones are dropped and logged.

The design docs changed in two places while building: the SPA uses a 50-line router instead of `wouter-preact`, and the web tests use jsdom because happy-dom kept `javascript:` hrefs through DOMPurify.

## Attachments in R2 (2026-11-20)

With the optional `FILES` R2 binding, every new attachment goes to R2 and direct uploads work ([ADR 0009](adr/0009-attachments-in-r2.md), README "Attachments over 4 MB (R2)"). Without it, the board behaves as before.

- Verified against real R2 on 2026-11-20: a throwaway Worker built from this code, bound to bucket `open-board` in the `xk` Cloudflare account, took `vb post --attach` of 3 MB (in-request, stored in R2), 25 MB and 100 MB (104,857,600 bytes, direct uploads through the Worker URL; the 100 MB one in 27 s). `vb download` gave back the same SHA-256 for each, and a `Range` read answered 206 with `content-range` and the sandbox CSP. The test objects and the Worker were deleted after.
- Verified end to end on `wrangler dev` with local R2: `vb post --attach` of a 100 MB (104,857,600 byte) file, `vb download` back, SHA-256 equal. `E2E_ATTACH_MB=100 pnpm e2e` repeats it; the default run uses 6 MB.
- Uploads go to a Worker URL signed with HMAC (`UPLOAD_SECRET`, or a key derived from `ADMIN_SECRET`); the Worker streams the body into R2 without the DO. With R2 S3 credentials they are presigned S3 PUTs instead. That mode passes the AWS SigV4 test vector and checks what it signs, but no run against real R2 yet.
- Downloads from R2 stream through the Worker with `Range`. The SQLite path honors `Range` too.

## Left out

[SPEC.md](../SPEC.md#left-out) lists what's left out and why: Slack, GitHub and Linear sync, Vercel OIDC and team roles, the grants API, waking watchers, Vercel Sandbox policy, multiple teams, data residency.

## Not done

- No deploy of the app yet. Everything above ran against `wrangler dev`, except the real-R2 run, which used a throwaway Worker deleted after.
- `main` has no branch protection. `gh signoff install` would require the `signoff` status on PRs.
