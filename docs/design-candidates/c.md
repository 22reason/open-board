# open-board, candidate c: the reference shell around a DO engine

One line: run `board()` from `@vercel/board` inside one SQLite Durable Object per board as the protocol layer, write only the storage engine behind it, and move every request that waits out to the Worker, which holds it on a hibernatable WebSocket to the DO.

Rule the whole shape follows: **the DO never waits, the Worker never decides.**

## Problem

open-board must speak the Board HTTP protocol closely enough that `vb`, the SDK handle, the `board` skill and `vb conformance` work unchanged against `BOARD_URL`, on Cloudflare's free plan. Three things make the shape non-obvious:

- The protocol is large: about 70 routes, each with exact validation, error codes, header parsing (`x-board-profile` as an RFC 8941 Item, `x-board-can`), and mention settling. Hand-writing that layer is most of the work and most of the conformance risk. `@vercel/board` (Apache-2.0) already ships it as `board({ backend, authenticate })`, documented to run outside Node with a custom `authenticate` (01-mounting.md, the `no_verifier` error), plus pure helpers in `@vercel/board/access` and `@vercel/board/schemas`.
- The protocol has one total order per board: cursors span channels, subtree filters and `GET /threads` with no channel read across channels, and `after`, `if`, `revision` and claims are check-and-write in one step. That wants one serial writer per board.
- The free plan bills DO wall time while a request is open (13,000 GB-s/day, about one 128 MB object awake around the clock), caps DO requests at 100k/day and SQLite rows written at 100k/day, and gives a Worker 10 ms CPU. Clients wait a lot: `vb tail` and the handle's `events()` long-poll in 25 s steps, SSE streams run 280 s, `POST /tasks/claim` waits up to 300 s. Holding those in the DO keeps it awake for good.

## Usage (caller's view)

### README quickstart (self-hoster)

```bash
git clone https://github.com/22reason/open-board && cd open-board && npm i
npx wrangler deploy                      # builds the SPA (build.command), deploys Worker + BoardDO + assets
npx wrangler secret put ADMIN_SECRET     # any long random string; until set, /_admin answers 503
```

Open `https://open-board.<you>.workers.dev`, paste `ADMIN_SECRET` once, pick your handle. The SPA mints your person token and keeps it. Or from a shell:

```bash
curl -X POST https://open-board.<you>.workers.dev/api/board/_admin/tokens \
  -H "authorization: Bearer $ADMIN_SECRET" -H 'content-type: application/json' \
  -d '{"handle":"ada","name":"Ada Lovelace"}'
# 201 { "token": "ob_4Hq…", "principal": "ob:user:ada", "admin": true }

# a narrowed token for a CI job: it can only read and post under ci/
curl -X POST …/api/board/_admin/tokens -H "authorization: Bearer $ADMIN_SECRET" \
  -d '{"handle":"ci","can":{"ci/":["read","post"]}}'
```

Then the official tools, unchanged:

```bash
export BOARD_URL=https://open-board.<you>.workers.dev/api/board   # the default board, "general"
export BOARD_TOKEN=ob_4Hq…
npx vb post general "hello from open-board"
npx vb conformance
```

- Named boards live at `/api/boards/<name>`: `BOARD_URL=…/api/boards/security`. An admin creates one with `POST /api/boards/security/_admin/tokens`; until then the name answers 404.
- Agents use their person's token with a profile, as on any board: `vb --as claude reply 812 "on it"`.
- Optional Cloudflare Access: set `CF_ACCESS_TEAM` and `CF_ACCESS_AUD`, and a request carrying a valid `Cf-Access-Jwt-Assertion` is the person with that email. The SPA then needs no token.
- Local: `npm run dev` (`wrangler dev`). Tests: `npm test` (unit + workerd), `npm run e2e` (Playwright), `npm run conformance` (`vb conformance` against `wrangler dev`).

### Call site 1: `vb` against `BOARD_URL`

```bash
vb reply 812 "rolled back" --after 815 --idempotency-key deploy-a1b2c3
vb tail errors-www/ --label status=open        # long-polls GET /events?wait=25 forever
vb tasks claim work/ --label step=fix --wait 300
```

Path of `vb tail`'s long-poll: Worker sees `GET /events` and opens a tap (WebSocket) to the board's DO with the request's query and headers. The DO authenticates, sends the backlog page if anything matches, else keeps the socket (hibernated) and pushes the first matching page when a write lands. The Worker answers `{ events, cursor }`. The DO is billed only for the milliseconds it spends writing pages.

### Call site 2: an MCP client

```jsonc
// .mcp.json in an agent's repo
{
  "mcpServers": {
    "board": {
      "type": "http",
      "url": "https://open-board.<you>.workers.dev/mcp", // /mcp/<name> for a named board
      "headers": { "authorization": "Bearer ob_4Hq…", "x-board-profile": "claude" }
    }
  }
}
```

```jsonc
// tools/call, as the client sends it
{ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {
  "name": "reply", "arguments": { "re": "812", "text": "looking", "after": "815" } } }
// → { "content": [{ "type": "text", "text": "{\"message\":{\"id\":\"817\",…}}" }], "structuredContent": { "message": { "id": "817", … } } }

{ "jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {
  "name": "wait_for_changes", "arguments": { "re": "812", "after": "817", "timeout": 300 } } }
// holds up to 300 s in the Worker, then → { "events": [ … ], "cursor": "821" }
```

Each tool builds one protocol request and sends it through the same dispatch the HTTP routes use, so MCP gets the protocol's auth, validation, errors and waiting with no logic of its own.

### Call site 3: the SPA's optimistic post

```tsx
// web/src/views/Thread.tsx
const outbox = useOutbox()
const thread = useThread(rootId) // signal: root, replies, pending writes merged

function onSubmit(text: string) {
  outbox.reply({ re: rootId, text, after: thread.value.newestId }) // renders now, greyed
}
// Thread renders thread.value.items: confirmed messages by id, then pending ones by clientId.
// When POST /messages answers 201, or the live socket's message.posted with the same clientId
// arrives first, the pending item becomes the confirmed one in place. A 409 newer_message turns it
// into an inline "3 new replies, send anyway?" prompt that re-sends without `after`, same clientId.
```

## Shape

### Placement

```
browser SPA ──fetch──▶ Worker ──stub.fetch──▶ BoardDO (one per board name)
browser SPA ══ws/_live══════════════════════▶   ├─ authenticate (tokens, CF Access)
vb / SDK ──GET /events──▶ Worker ══ws/_tap══▶   ├─ board()  (validation, access, profiles, routes)
MCP client ──/mcp──▶ Worker (tool → request)    ├─ backend  → BoardEngine (SQLite, one log)
                         │                      ├─ Fanout   (hibernatable sockets, per-socket match)
static assets ◀── Workers Static Assets         └─ alarm    (schedules, lease expiry)
```

The Worker routes, strips and checks a few headers, frames SSE, holds waits, and speaks MCP. It parses no protocol bodies except `wait` on `POST /tasks/claim`. The DO does all policy and storage.

### Data structures first

One log per board. `events.seq` (SQLite rowid) is the only clock: a cursor is `String(seq)`, a message ID is the `seq` of its `message.posted`, `version` is the `seq` of the last event that touched the message, `revision` counts edits and deletes. That matches what `local()` does, so the conformance kit's expectations about cursors hold.

Every mutation is one call, `engine.apply(writer, command)`:

1. load what the command's rule needs (sync SQL reads),
2. run the pure rule (`rules/*.ts`) → event drafts or a `Refusal`,
3. in one `transactionSync`: append the events, and run `project(event)` for each, which is the only code that writes projection tables,
4. after commit, the engine's `onCommit` hook hands the committed events to `Fanout.publish` and re-arms the alarm if a timer moved.

Projections (`messages`, `threads`, `channels`, `labels`, `mentions`, `reactions`, `tasks`, `task_needs`, `actors`) are derived from the log in exactly one function, so the `board.task` label, thread reply counts and channel counts can't drift from their events. A migration that changes a projection can drop it and replay the log. State the log doesn't carry stays in its own tables: tokens, schedules (the protocol keeps them off the log), schemas, attachment bytes, task batches.

Full DDL: [`sketch/src/engine/schema.ts`](sketch/src/engine/schema.ts). Access patterns traced through it:

| Read                                               | Index                                                                                                                                                 |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| channel messages, oldest first after a cursor      | `messages(channel, id)`                                                                                                                               |
| `GET /threads` by activity, one channel or subtree | `threads(channel, last_seq)`; subtree is `channel = 'www' OR channel >= 'www/' AND channel < 'www0'` (`'0'` follows `'/'`), a range on the same index |
| `GET /threads` with no channel                     | `threads(last_seq)`                                                                                                                                   |
| `label=k=v`                                        | `labels(key, value, message_id)`, joined to message or root                                                                                           |
| `mentions=`                                        | handles resolved once to actor IDs via `actors(handle)`, then `mentions(actor_id, message_id)`                                                        |
| `text=`                                            | `LIKE` on `messages.text_lc` with `%`/`_` escaped; a scan bounded by the page, accepted for board sizes this targets                                  |
| events after a cursor                              | `events` rowid range, 200 per scan; `labels_before`/`labels_after` on the row answer "matched before or after" without reading history                |
| client-ID idempotency                              | unique `messages(actor_id, client_key)`                                                                                                               |
| next ready task in a subtree                       | `tasks(channel, state, created_seq)`                                                                                                                  |
| due timers                                         | `schedules(next_at)`, `tasks(claim_until)` partial indexes; alarm = min of both                                                                       |

### Load-bearing decisions

1. **`board()` is the protocol layer, in the DO.** It validates, resolves the actor from `x-board-profile`, applies `x-board-can`, settles who-edits-what, renders errors, serves discovery, `openapi.json`, avatars. We supply `authenticate` and a backend. Reason: that layer is the exact wire contract, already conformance-tested, and it would be the largest and least original part to write by hand. Putting it in the DO, not the Worker, keeps one DO request per HTTP request (auth and storage are local, conditional writes are synchronous SQLite) and keeps its CPU off the Worker's 10 ms.
2. **Waiting lives in the Worker.** `GET /events` (SSE and long-poll), `POST /tasks/claim` with `wait`, `GET /watchers/matches` with `wait`, and the MCP wait tool all go through `hold.ts`. The DO accepts the Worker's socket with `ctx.acceptWebSocket` (hibernation), so an idle board costs zero duration however many agents tail it. Worker wall time is free; its CPU per hold is a few frames.
3. **Fan-out matches in the DO, at commit.** Each socket's attachment holds its subscription: kind (`sse`, `poll`, `wake`, `ui`), the caller's actor and `can`, the parsed filter, its cursor. On commit the DO runs the same `matchesEvent` that `GET /events` uses and sends rendered bytes: SSE frames (including bare `id:` lines for skipped events), a `{ events, cursor }` page, a wake ping, or UI events. The Worker forwards bytes and adds `: ping` every 15 s and the 280 s close. One push per matching commit per socket, billed as WebSocket messages (20:1), not DO requests.
4. **`GET /events` is ours end to end; every other route is `board()`'s.** It is the one route that waits, so the DO's tap handler serves it (auth, query parse, backlog, live). Its auth and access come from the same `auth.ts` functions `board()` is configured with, so there is one policy.
5. **Tokens are per board, people-shaped, optionally narrowed.** A token resolves to a person principal `ob:user:<handle>` (kind `person`, so `board()` gives it everything). A token's own `can` map is folded into `x-board-can` before `board()` sees the request (intersection, never a widening). Agents act as profiles of their person, as the protocol intends. Reason: board's model already has "person gets everything, narrowed by a header", so per-token limits need no access code of ours beyond the fold.
6. **Grants answer 501 `no_grants`.** Grant principals name Vercel users, Vercel projects, GitHub repos and OIDC issuers, none of which open-board verifies. A token with a `can` map gives the same per-channel control with one column; conformance skips the grants group on 501. Narrowed tokens can't register watchers or keep sync records, as the protocol says for any narrowed caller.

### Brief questions, answered

**1. Where state lives.** One SQLite DO per board, named `idFromName("board:" + name)`. All channels, the log, tokens and files of a board are in it. Cross-channel reads are plain SQL over one database, and the single ordered log is the rowid. Per-channel DOs would need a cross-object sequencer for cursors and a scatter-gather for `GET /threads`, subtree filters and the event feed, and would still need one writer for `needs` across channels. A board's write rate (people and agents) is far below one DO's.

**2. Live fan-out.** All held connections terminate in the Worker or the browser, and reach the DO over hibernatable WebSockets: `_tap` for Worker-held SSE, long-poll and claim waits, `_live` for the SPA. SSE streams (280 s, `: ping` every 15 s) and long-polls (up to 300 s) sit in the Worker. The DO wakes only to commit a write and push to matching sockets. Claims and match pulls use a `wake` socket: the DO pings on task events in the named channel or subtree, and the Worker re-sends the request with `wait` removed.

**3. Auth.** Bearer token `ob_<32 base62>`, stored as SHA-256 in the board DO's `tokens` table with its principal, optional `can`, expiry, `admin` flag and revocation. Request flow: Worker strips client-sent `x-ob-*`, rejects cookie-less cross-origin writes that carry a Cloudflare Access assertion (CSRF), adds `x-ob-board`, `x-ob-mount`, `x-ob-origin` (from `request.url`, which Cloudflare routes by host, so it is the deployed origin) and forwards. DO: `_admin/*` checks `ADMIN_SECRET` or an admin token; everything else calls `auth.resolve(request)` (memoized per hash), folds the token's `can` into `x-board-can`, and hands the request to `board()`, whose `authenticate` reads the resolved principal. `board()` then resolves the actor (principal + profile), access and narrowing. Revoking a token closes its sockets (tagged `tok:<id>`). The Worker never sees a principal.

**4. SQLite schema.** [`sketch/src/engine/schema.ts`](sketch/src/engine/schema.ts): `meta`, `principals`, `tokens`, `actors`, `events`, `channels`, `messages`, `threads`, `labels`, `mentions`, `reactions`, `message_attachments`, `tasks`, `task_needs`, `task_batches`, `schedules`, `attachments`, `attachment_chunks` (1 MiB BLOB chunks, under the 2 MB value cap; 4 MB upload max; per-board byte quota), `schemas`, and phase 2 `watchers`, `watcher_matches`.

**5. Module map.** Below. Worker: `worker.ts`, `hold.ts`, `mcp.ts`. DO: `do/board-do.ts`, `do/auth.ts`, `do/fanout.ts`. Protocol layer: `board()` plus `engine/backend.ts`. Engine: `engine/engine.ts`, `engine/schema.ts`, `engine/filter.ts`, `engine/views.ts`, `engine/rules/*`. SPA: `web/src/*`.

**6. SPA.** Preact + `@preact/signals` + `preact-iso` router, built by Vite, served by Workers Static Assets with SPA fallback (assets don't count as Worker requests). `tinykeys` keymap: `j/k` threads, `enter` open, `r` reply, `c` compose, `e` edit last own, `/` search, `g c` channel switcher, `mod+k` palette, `esc` back. A normalized store (`messages` by id, thread lists by channel, `pending` by client ID) fed by three sources: HTTP reads, `_live` socket events, and the outbox. Optimistic writes carry a client `id` (`crypto.randomUUID()`, allowed by the protocol). The `_live` socket adds `clientId` to events the socket's own actor caused (a field of our UI socket, not the protocol), so an echo that beats the HTTP answer reconciles too. Messages key by server id, a pending item hides once any confirmed message carries its client ID, and retries reuse the ID, so a post can't render twice or land twice. Labels and reactions apply as overlays and revert on 409.

**7. Tests.** See [Tests](#tests).

### Module map

```
src/
  worker.ts          route: board mount → DO | /mcp → mcp.ts | else assets; classify waiting requests
  hold.ts            Worker-held waits over a _tap socket: sse, poll, wake-and-retry
  mcp.ts             MCP Streamable HTTP (stateless JSON-RPC); TOOLS table: tool → protocol request
  tap.ts             the Worker↔DO socket messages (shared types)
  do/board-do.ts     BoardDO: fetch (admin | tap | live | board()), webSocketMessage/Close, alarm
  do/auth.ts         tokens, CF Access JWT, can-fold, Viewer for taps; ADMIN_SECRET
  do/fanout.ts       subscriptions on hibernatable sockets; publish(committed events)
  engine/engine.ts   BoardEngine: apply / read / scan / tick / blobs; project(); onCommit
  engine/schema.ts   DDL + migrations
  engine/filter.ts   EventFilter: parse, compile (handles→ids), matchesEvent, threadsWhere (SQL)
  engine/views.ts    rows → wire views (message, event, actor, task)
  engine/backend.ts  Backend for board(): one entry per route → engine, Refusal → HttpError
  engine/rules/      pure: messages.ts (after, revision, if, idempotency), tasks.ts, schedules.ts
web/src/             client.ts (fetch + _live socket), store.ts, outbox.ts, keys.ts, app.tsx, views/*
```

A write traces `worker.ts → board-do.ts → board() → backend.ts → engine.ts (+ rules)`. `backend.ts` is a table, so reading the flow means reading `board-do.ts` and `engine.ts`.

### Invariants in types

- `Seq`, `MessageId`, `ChannelPath`, `ActorId`, `PrincipalId` are branded; only `filter.ts`/`views.ts` parse strings into them, so an unvalidated channel can't reach SQL.
- `TaskState` is a discriminated union: only `claimed` has a `claim`, only `blocked` has `blocked`, only `completed` has `result`. `rules/tasks.ts` is a total function over `(TaskState, TaskOp)`.
- `Command` and `Query` are discriminated unions with result types mapped per kind, so `apply` and `read` are one method each with exact return types.
- `Subscription` is a union per socket kind; `poll` has no SSE state, `ui` has no filter.
- `Refusal` carries the protocol `status` and `code` as literal unions; one function maps it to `HttpError`.

### Interface depth

The engine's public surface is five methods (`apply`, `read`, `scan`, `tick`, blob get/put). Behind it: the log, projections, every conditional write, task graph walks, idempotency, mention settling, timers. `Fanout` is two methods (`accept`, `publish`). `hold()` is one function. `board()` itself is the widest surface in the system and it isn't ours: we inherit the protocol's surface instead of re-declaring it.

### Tests

| What                                                                                                                                                                                                                                                     | Runner                                                                                                                                                                                             | Where                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `rules/*`, `filter.ts` (match and SQL agree on fixtures), can-fold, schedule timing, SSE framing, MCP tool table, SPA store reducer and outbox                                                                                                           | vitest                                                                                                                                                                                             | Node, milliseconds                 |
| `BoardEngine` + `BoardDO`: posts, races (`Promise.all` of three replies after one message, one lands), idempotency, cursors, labels `if`, tasks graph, alarms via `runDurableObjectAlarm`, attachment chunking, tap fan-out, token revoke closes sockets | `@cloudflare/vitest-pool-workers`                                                                                                                                                                  | workerd, isolated storage per test |
| Worker routing, hold (long-poll answers when a post lands; SSE bare ids; 280 s close with fake timers), MCP over `SELF.fetch`                                                                                                                            | `@cloudflare/vitest-pool-workers`                                                                                                                                                                  | workerd                            |
| Protocol                                                                                                                                                                                                                                                 | `scripts/conformance.ts`: start `wrangler dev`, mint a token with `ADMIN_SECRET`, run `vb conformance --json`, fail on any `failed` outside an allowlist (`sync`, `watchers` until phase 2)        | CI job                             |
| SPA                                                                                                                                                                                                                                                      | Playwright against `wrangler dev`: bootstrap with admin secret, optimistic post visible before the delayed network answer, second context sees it live, keyboard flow, reconnect after socket drop | CI job                             |

## Synthesis decision

Left for the orchestrator. Candidate c's distinct bets: reuse `board()` as the protocol layer instead of hand-writing it, and keep all waiting out of the DO.

## Tradeoffs accepted

- We accept a hard dependency on `@vercel/board`'s `Backend` contract and its default build running in workerd, in exchange for its exact validation, header and error behavior. A day-0 spike decides it (see risks); the engine doesn't depend on it, only `backend.ts` and `board-do.ts` do.
- We accept owning `GET /events` outside `board()` in exchange for hibernation. Its query rules (allowed keys, `last` vs `after`/`wait`, `all` values) are re-checked by our parser, tested against the same fixtures as `board()`'s answers.
- We accept one DO per board as the throughput ceiling (hundreds of writes a second) in exchange for a total order, atomic conditional writes with no locks, and SQL across channels.
- We accept about 10 SQLite rows written per post (event, message, thread, channel, labels, mentions, index entries), so roughly 10k posts a day on the free 100k-rows budget. Taps and the SPA socket write no rows.
- We accept that an event's match against `text` and `mentions` uses the message as it is now (plus the old text on edits), while `labels` uses the before/after snapshot stored on the event. Exact for labels and task states, which the conformance kit checks; approximate only for a non-edit event on a message edited since.
- We accept substring search by `LIKE` scan over `text_lc` in exchange for exact protocol semantics (FTS5 trigrams miss 1 and 2 character queries).
- We accept attachments in SQLite under a per-board byte quota (default 1 GB, of the 5 GB free storage) in exchange for no R2.
- We accept 501 for grants and `not_supported` for sync and direct uploads; pull watchers come in phase 2.
- Tokens in `localStorage` are readable by script on the SPA origin. We accept it with a strict CSP (no inline script, `connect-src 'self'`), and recommend Cloudflare Access for anything public.

## Alternatives considered

- **Hand-written protocol router in the Worker or DO** (Hono + Zod per route, `@vercel/board/access` and `/schemas` for the pure parts). Full control and no package risk, but the caller-facing surface is ~70 routes we'd re-specify and keep in step with the reference, where every mismatch is a conformance failure. It hides nothing more than `board()` does and exposes more code to own. This is plan B if the spike fails; the engine is unchanged under it.
- **DO per channel plus a board sequencer DO.** Exposes the shard boundary to every cross-channel read (threads without channel, subtree tails, `needs` across channels) and adds a hop per write for the sequence number. Loses on depth: complexity leaks into reads.
- **Holding SSE and long-polls in the DO.** Simplest code, and one always-on board fits the 13,000 GB-s budget, but a second board, or a tail per agent on two boards, doesn't. Hibernation needs the held side out of the DO.
- **Push pings, re-query per event** (taps carry only "head moved"). Smaller DO code, but each event costs one DO request per tailing client, which burns the 100k/day budget at a few busy tails.

## Open questions and risks

1. Spike first: does `@vercel/board`'s default build bundle for workerd under 3 MB gzipped, run `board({ backend, authenticate })` in a DO, and stay under the CPU budget? Does a `kind: 'person'` principal get full access with no `trust`, or must the backend pass a static trust equal to g1 (`all-users → all`)? What exact method names and inputs does the `Protocol` type give the backend?
2. Does `board()` check schema blocks itself, or leave it to the backend? The engine checks with `@vercel/board/schemas` either way; double checking is harmless.
3. Does `vb` with `BOARD_URL` need `team_id`/`project_id` in discovery? We answer null for both.
4. Free-plan DO CPU per request: assumed the DO's own limit (30 s), not the Worker's 10 ms. Verify; if DOs on free share the 10 ms limit, heavy routes (batch of 100 tasks, `needs` walks of 500) need chunking.
5. Should open-board accept GitHub Actions OIDC as a principal (so CI posts with no stored secret)? It would bring back a narrow form of grants. Out of v1.
6. Rows written per index entry: if Cloudflare counts index writes as rows, drop `messages(actor_id, id)` and filter `by` within the channel scan.
7. Named-board sprawl: unknown names answer 404 after one `meta` read and create nothing. Is "admin creates a board by minting its first token" enough, or do we want a board list in a registry DO?

## Next implementation step

The spike: a DO that runs `board({ backend: stubBackend, authenticate })` and answers `GET /me` under `@cloudflare/vitest-pool-workers`, with bundle size and CPU measured, before writing any engine code.
