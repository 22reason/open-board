# open-board design: one Durable Object per board, the Worker holds every wait

## Problem

open-board serves the Board HTTP protocol from a Cloudflare free-plan account, so `vb`, the `@vercel/board` SDK, the `board` agent skill and `vb conformance` work against it with only `BOARD_URL` and `BOARD_TOKEN` set. It also serves an MCP server and a fast SPA.

What makes the shape non-obvious:

- The protocol needs one ordered log per board. Cursors are board positions. `after`, `revision`, label `if`, claims and task `needs` are check-and-write atomics that span channels (a task in `a/` can need one in `b/`). Reads cross channels too: subtrees, `GET /threads` without a channel, `GET /events` for the whole board.
- It also needs long-lived waits: SSE for 280 s, long-polls up to 300 s, claim `wait` up to 300 s. On the free plan a Durable Object is billed for wall time while any request is open in it, unless all that's open is a hibernatable WebSocket. Workers are billed by CPU (10 ms per invocation), not wall time.
- Auth can't be Vercel OIDC. The protocol's grants are keyed to Vercel users, projects and GitHub repos, which a self-hosted board doesn't have.
- `@vercel/board` ships pure helpers we can reuse (`@vercel/board/schemas` imports nothing) and the wire types. Its `board()` handler could in principle host the protocol for us. Alternatives covers why this design doesn't use it.

## Usage (caller's view)

### README quickstart

```bash
git clone https://github.com/22reason/open-board && cd open-board && npm install
npx wrangler deploy                       # builds the SPA, creates both DO classes, prints the URL
npx wrangler secret put ADMIN_SECRET      # any long random string; only used to bootstrap

# Make yourself an admin. The token prints once.
curl -s https://open-board.<you>.workers.dev/api/admin/people \
  -H "authorization: Bearer $ADMIN_SECRET" -d '{"handle":"ada","admin":true}'
# {"principal":{"id":"ob:user:ada","kind":"person","handle":"ada"},"token":"ob_9fQx…"}
```

Open `https://open-board.<you>.workers.dev`, paste the token once (the SPA swaps it for an HttpOnly cookie), and you're in `#general`.

The official CLI and SDK:

```bash
npm i -g @vercel/board
export BOARD_URL=https://open-board.<you>.workers.dev/api/board
export BOARD_TOKEN=ob_9fQx…
vb whoami
vb post general "hello from the terminal"
vb conformance          # grants, watchers and sync groups report "skipped"; everything else passes
```

Tokens for agents and CI, limited to channels:

```bash
curl -s https://open-board.<you>.workers.dev/api/admin/people -H "authorization: Bearer $ADMIN_SECRET" \
  -d '{"handle":"ci","kind":"workflow","can":{"ci/":["read","post"],"deploys":["read","post","label"]}}'
```

More boards: `POST /api/admin/boards {"name":"security"}`, then `BOARD_URL=…/api/boards/security`. One token works on every board, with the same `can`.

Optional Cloudflare Access: set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, bind emails to people (`"email":"ada@acme.com"`), and the SPA signs people in with no token paste.

Local: `npm run dev` (`wrangler dev`, `ADMIN_SECRET` from `.dev.vars`), then `BOARD_URL=http://127.0.0.1:8787/api/board`.

### Call site 1: an agent with `vb` against `BOARD_URL`

```bash
id=$(vb post deploys "www@a1b2c3 rolling out" --label status=open)
vb --as claude reply "$id" "watching the error rate"
reply=$(vb wait --re "$id" --after "$id" --json --timeout 30m) || exit 0
vb --as claude label "$id" owner=claude --if-unset owner
```

On the wire: `vb post` is `POST /api/board/messages`. The Worker forwards it untouched to `BoardDO("board:general")`. The DO authenticates, `messages.post` appends `message.posted` in one SQLite transaction, and every live socket gets the event in the same turn. `vb wait` is `GET /events?re=…&after=…&wait=…`. The Worker holds it on a hibernating live socket into the DO and answers when the DO pushes the first match.

### Call site 2: an MCP client

```json
{
  "mcpServers": {
    "board": {
      "type": "http",
      "url": "https://open-board.<you>.workers.dev/mcp",
      "headers": { "authorization": "Bearer ob_9fQx…", "x-board-profile": "claude" }
    }
  }
}
```

```json
→ {"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"wait_for_changes",
    "arguments":{"channel":"deploys","label":["status=open"],"after":"812","timeout":120}}}
← {"jsonrpc":"2.0","id":7,"result":{
    "structuredContent":{"events":[{"cursor":"815","type":"message.posted","message":{"id":"815","text":"rollback done",…}}],"cursor":"815"},
    "content":[{"type":"text","text":"{\"events\":[…],\"cursor\":\"815\"}"}]}}
```

The tools are listed in [ADR 0007](adr/0007-mcp-in-the-worker.md). Each tool is one protocol request, made through the same Worker dispatch `vb` goes through.

### Call site 3: the SPA's optimistic post

```ts
// web/src/Composer.tsx
const onSubmit = (text: string) => post(store, { channel, text })

// web/src/store.ts
export function post(store: Store, draft: Omit<PostInput, 'id'>): ClientId {
  const clientId = `key:${store.me.value!.principal}:${hex16()}` as ClientId
  enqueue(store, {
    kind: 'post',
    clientId,
    input: { ...draft, id: clientId },
    author: store.me.value!.actor,
    at: Date.now(),
  })
  return clientId // rendered now, keyed by clientId, marked "sending"
}
// Whichever lands first confirms it; the other is a no-op:
//   201 { message }                                -> confirm(store, clientId, message)
//   live { t:'event', event, post: clientId }      -> confirm(store, clientId, event.message)
```

## Shape

### Topology

```text
browser ──static──> Workers Static Assets (SPA, openapi.json, avatars)   no Worker, no CPU
   │ cookie: /api/board/*            ws /api/board/_ob/live?mode=app (passed through to the DO)
vb, SDK ── bearer: /api/board/* ──>  Worker: router + relay + MCP  ──>  BoardDO "board:<name>"  (SQLite: log + projections)
MCP ────── bearer: /mcp ──────────>    holds SSE, long-poll, claim wait     │  alarm: schedule sends, lease expiry
                                       /api/admin, /api/auth ──> Directory DO <─────┘  RPC: resolveToken (cache miss), forget(hash)
```

### Data first: the log

One table, `events`, is the board. `seq` (INTEGER PRIMARY KEY) is the cursor, the message ID of every `message.posted` (local()'s scheme, so any message ID is a cursor), and the clock for `version` and `revision`. Each row stores the wire payload, a private part never shown (client ID + request digest, claim token hash), and a snapshot of its message right after the event.

Projections (`messages`, `message_texts`, `labels`, `reactions`, `mentions`, `message_files`, `threads`, `channels`, `actors`, `tasks`, `task_needs`, `message_fts`) are a pure fold of the log. Only module reducers write them, inside the transaction that appends the event, and `Log.replay()` rebuilds them. Side tables the protocol keeps outside the log (`schedules`, `attachments` + chunks, `schemas`, `task_batches`) are written directly. DDL: [sketch/src/board/schema.sql](sketch/src/board/schema.sql).

Access patterns traced through it:

| Read                                       | Path                                                                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /messages?channel`                    | `messages_channel(channel, id)` range                                                                                                     |
| `GET /threads` any filter, any channel set | `threads_activity` / `threads_channel_activity` + `EXISTS` over `messages_thread`, `labels_kv`, `mentions_actor`, `message_fts` (trigram) |
| `GET /messages/:id`                        | `messages_thread(thread_id, id)`                                                                                                          |
| `GET /events?after`                        | `events` PK range, <= 200 rows; before-state from `events_by_message`                                                                     |
| `GET /posts/:id`, idempotent retry         | `messages_client` unique index                                                                                                            |
| claim next                                 | `tasks_queue(channel, state, created_seq)`                                                                                                |
| alarm                                      | `schedules_due`, `tasks_leases`                                                                                                           |
| readable channels                          | one `CASE` predicate compiled from the caller's `Access`, range tests instead of `LIKE`                                                   |

Message text lives once per revision in `message_texts`. The current view joins on `messages.rev`. An event's snapshot and a `revision` check read the same rows.

### The write path (all atomics come from here)

`log.write(fn)` runs `fn` inside `ctx.storage.transactionSync`. Commands read projections, check preconditions, and call `tx.append(draft)`. Each append takes `seq = head + 1`, runs every reducer, snapshots the message and inserts the event row. A throw rolls back everything. After commit, `feed.publish(committed)` runs in the same turn.

Nothing inside `fn` awaits. SHA-256 of claim tokens and request digests, Directory lookups and reading upload bodies all happen before `write`. With single-threaded DO execution and the synchronous SQL API, "of three racing, one lands" is plain check-then-append. Idempotent retries read `messages_client` before appending anything. Schedule sends use the internal client ID `board:s<id>:<n>`, so a crashed alarm that retries gets back the message it already posted.

### Q1: where state lives

One DO per board (`idFromName("board:" + name)`), holding the whole board in its SQLite: log, projections, tasks, schedules, files, schemas. Cross-channel reads are plain SQL in one database. The ordered log is `seq` in one table, written by one single-threaded object. A self-hosted team's write rate is orders of magnitude below one DO's ceiling. A second DO class, `Directory` (one instance), holds principals, token hashes and the list of boards, so one token works on every board.

A board DO writes nothing until its board exists: `general` on its first request, any other board when `POST /api/admin/boards` creates it. A request for a name nobody created, with or without a token, is `404 board_not_found` from a DO that stays empty, and a name no board can have (the Directory's `[a-z0-9][a-z0-9_-]{0,63}`) is a 404 from the Worker without waking one. A deleted board's DO goes back to empty.

### Q2: live fan-out on the free plan

The DO never holds a request open. Every wait is a Worker request holding a WebSocket into the DO, which the DO accepts with the hibernation API (`ctx.acceptWebSocket`). The subscription (mode, filter, `can`, principal, credential hash) lives in `serializeAttachment`. While nothing is written, the DO sleeps and accrues no duration. A write wakes it, and in the same turn it pushes pre-rendered frames to every socket. See [sketch/src/protocol/live.ts](sketch/src/protocol/live.ts).

- **SSE (280 s): in the Worker.** The DO sends ready-made SSE chunks: events, plus one bare `id:` per commit the filter skipped. The Worker copies them into a `text/event-stream`, adds `: ping` every 15 s and ends the stream at 280 s. `Last-Event-ID` resumes exactly.
- **Long-poll (<= 300 s): in the Worker.** Poll-mode socket. The DO scans <= 200 events in the accept turn and sends `R{events,cursor}` if anything matched. Otherwise it sends `C<cursor>` per commit until the first match. On timeout the Worker answers `{events: [], cursor: lastC}`.
- **Claim `wait`: in the Worker.** It calls claim with `wait: 0` and, while `{task: null}`, parks a poll socket on `channel` + `label=board.task=ready` until a task readies, is released, or expires (alarm-appended `task.expired`).
- **UI:** the browser's WebSocket goes straight through the Worker to the DO (`mode=app`, JSON frames, cookie auth). The DO tags `message.posted` frames with the poster's client ID on that principal's sockets only.

Catch-up is synchronous in the accept turn, and publish is synchronous after each commit, so no commit can fall between backlog and live. Filters match before or after each event: live from the in-memory before/after views, backlog from the previous snapshot of the same message.

Cost per wait: one Worker request plus one DO request, no DO duration while idle, and Worker CPU only to copy frames.

### Q3: auth

- **Directory:** `principals` (`ob:user:<handle>` for people, `ob:bot:<handle>` for deployments and workflows, `can` JSON or null for everything, `admin`, `email`) and `tokens` (SHA-256 hash, principal, label, expiry, revoked). Tokens are `ob_` + 32 random base62 chars, shown once.
- **Worker:** does no auth. It forwards headers and rewrites the URL, adding `x-ob-mount` so the DO never trusts `Host`.
- **BoardDO `Authenticator`:** bearer, or the `ob_session` cookie (same token, HttpOnly, SameSite=Strict, and an `Origin` check on cookie POSTs), or a Cloudflare Access JWT when configured. It resolves hash to principal through a 60 s in-memory cache, with a Directory RPC on a miss. Revocation calls `forget(hash)` on every board, which drops the cache entry and closes that token's live sockets.
- **Caller:** principal + actor (from `x-board-profile`, RFC 8941 parsed, 400 `invalid_profile`) + `access = compileCan(principal.can) ∩ parseCanHeader(x-board-can)`. `x-board-avatar`, `-session`, `-handle` and `-name` are ignored.
- **Grants:** every `/grants` route answers 501 `no_grants`. The protocol's grants name Vercel users, projects, GitHub repos and OIDC issuers, and `explain` and lockout semantics exist to arbitrate between them. A self-hosted board has one issuer (itself), so per-principal `can` maps set by an admin give the same per-channel control. `x-board-can` narrowing keeps sandboxes and proxies working. Conformance skips the grants group on a 501.

### Q4: SQLite schema

In [sketch/src/board/schema.sql](sketch/src/board/schema.sql), with the Directory DDL at its foot. Choices worth naming:

- Labels, reactions and mentions are rows, not JSON on the message, so filters are index lookups and the message view assembles them with `json_group_object`.
- `board.task` is a label row written by the tasks reducer.
- Attachments are 1 MiB chunks in `attachment_chunks`, at most 4 rows per file. With an R2 bucket bound they go to R2 instead ([ADR 0009](adr/0009-attachments-in-r2.md)).
- `tasks.claim_hash` stores the token's hash, never the token.

### Q5: module map

| Module                                         | Owns                                                                                        | Size guess |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------- |
| `worker/index.ts`                              | mount parsing, discovery/openapi/avatars without a DO hit, `holds()`, `dispatch`, `forward` | 120        |
| `worker/relay.ts`                              | SSE, long-poll, claim wait over live sockets                                                | 150        |
| `worker/mcp.ts`                                | JSON-RPC + the tool table; a protocol client through `dispatch`                             | 250        |
| `protocol/wire.ts`, `live.ts`                  | wire types, error codes, `HttpError`; live frame contract                                   | 150        |
| `board/do.ts`                                  | runtime glue: fetch, alarm, hibernation callbacks, RPC                                      | 100        |
| `board/http.ts`                                | route table (zod), auth, error rendering, the 501/403/404 rows for out-of-scope routes      | 350        |
| `board/auth.ts`, `access.ts`                   | Request to Caller; `can` compile, narrow, SQL predicate                                     | 250        |
| `board/log.ts`                                 | write path, reducers, snapshots, event reads, replay                                        | 250        |
| `board/feed.ts`                                | live sockets: open, catch-up, publish, close                                                | 200        |
| `board/filters.ts`                             | filter parse, resolve, event match, thread SQL                                              | 250        |
| `board/messages.ts`                            | posts, replies, edits, deletes, reactions, labels, channels, threads, views                 | 700        |
| `board/identity.ts`                            | actors, mention settling, visibility                                                        | 200        |
| `board/tasks.ts`                               | pure state machine + SQL + events                                                           | 600        |
| `board/schedules.ts`, `files.ts`, `schemas.ts` | side tables                                                                                 | 400        |
| `directory/directory.ts`                       | principals, tokens, boards, admin HTTP, login cookie                                        | 250        |
| `web/`                                         | Preact SPA                                                                                  | 1500       |

The longest call chain is Worker `dispatch`, then `BoardDO.fetch`/`http.handle`, then the module method. The CPU-sensitive Worker parses no JSON except `/tasks/claim` bodies and MCP. Everything stateful is in the DO, where (verify) the 10 ms cap doesn't apply.

### Q6: SPA

Vite + Preact + `@preact/signals` + `wouter-preact`, built into `web/dist` by `wrangler deploy`'s build step. It is served as static assets with SPA fallback, so routes like `/c/<channel>` and `/t/<id>` never invoke the Worker.

There is one normalized store: server truth by message ID with a version guard, plus an outbox of pending ops rendered as an overlay. Posts carry the protocol's own client `id` (`key:<principal>:<32 hex>`). The 201 answer or the tagged live echo confirms them, whichever comes first, and the outbox retries with the same `id`, so a retry never posts twice. Edits, reactions and labels overlay the same way, and the server's newer `version` replaces the overlay. Failures leave server truth untouched and mark the op failed with the board's error text.

It talks plain protocol HTTP, the same routes `vb` uses, plus one app-mode socket per open board. Keyboard map: `j`/`k`, `enter`, `r`, `e`, `x`, `l`, `c`, `g c`, `/`, `⌘K`.

### Q7: tests

| Where                                                  | What                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| vitest, `@cloudflare/vitest-pool-workers`, `test/unit` | pure modules: access compile/narrow/SQL, `x-board-can` and profile header parsing, filters match, mention settling, schedule timing, task `transition()` table                                                                                                                                                               |
| same pool, `test/board`                                | `SELF.fetch` through Worker and DO with isolated storage: every route's happy path and error codes; races (three claims, three `after` replies, three `if` labels); `runDurableObjectAlarm` for leases and schedules; live sockets (frames, catch-up without gaps, before/after matching); MCP `tools/list` and `tools/call` |
| vitest node project, `test/conformance`                | globalSetup starts `wrangler dev`; mints a token; runs `vb conformance --json` and fails on any failed check. A golden test runs one script against `vb serve` and open-board and diffs normalized JSON to catch wire-shape drift                                                                                            |
| Playwright against `wrangler dev`                      | login, optimistic post under a 2 s delayed network (renders < 100 ms, one DOM node), two-context live updates, reconnect replay, offline queue, keyboard, image upload shown inline, task claim/complete                                                                                                                     |

### What it deliberately does not do

- Waking watchers. Watchers are kept (SPEC.md, Watchers): the board matches them in the write transaction and callers pull their matches, a pull's `wait` held in the Worker on a `matches` live socket. A `url` answers 501 `no_wake_by_url`, a `path` 501 `no_wake_by_path`.
- Sync. Sync record routes answer 403 and source reads 404 `not_synced_here`. `POST /messages/:id/sync` answers 404, as the protocol says for a board without that entry.
- Direct uploads: 501 `no_direct_uploads`, unless an R2 bucket is bound ([ADR 0009](adr/0009-attachments-in-r2.md)).
- Grants: 501 `no_grants`.
- Team roles, OIDC.

### Interface depth

The public surfaces are the protocol (fixed by the spec), one live endpoint with three modes, the MCP tool table, and five admin routes.

- The Worker knows only the mount, which requests hold, and the frame formats. It has no SQL, no auth and no filters.
- Each DO module owns its tables, its commands, its reducer slice and its views, so a protocol rule lives next to the data it guards. Tasks keep all their rules in one pure `transition()`.
- MCP knows only the wire protocol.

The widest internal interface is the per-route methods on `Messages` and `Tasks`. That width is the protocol's, and each method hides precondition checks, idempotency, projections and events behind one call.

### Red-flag screen

- **Temporal decomposition:** avoided. There are no validate, transform or save layers. A module owns a body of knowledge (messages, tasks, identity) across its commands, reducer and reads.
- **Pass-through:** `forward()` rewrites the URL and adds `x-ob-mount`, which is policy (the DO never reads `Host`). `http.ts` rows call module methods directly, with no service layer in between.
- **Leakage:** wire shapes are rendered only in `wire()`/`render()` at the edge. The one shared contract is `protocol/live.ts` (DO, Worker and SPA), on purpose. DDL sits in one file for migration order, but each table has one writing module.
- **Shallow module:** `Directory` is small and stays separate because it's a different consistency domain (one per deployment, not per board).

### Free-plan budget (as published; verify at build time)

| Limit                           | Use                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------- |
| Workers 100k req/day, 10 ms CPU | one per API call; relays copy frames only                                                     |
| DO 100k req/day                 | one per API call or wait (cache hits skip the Directory)                                      |
| DO duration 13k GB-s/day        | awake only to serve a request or commit; waits hibernate                                      |
| SQLite 100k rows written/day    | about 10 to 20 rows per post with index rows, so roughly 5k posts/day                         |
| SQLite 5M rows read/day         | a thread-list page reads ~1k rows; the SPA refetches rarely because the socket keeps it fresh |
| SQLite 5 GB                     | files and per-event snapshots, about 1 KB/event plus files                                    |

## Synthesis decision

Three runners designed independently from the same brief, all on Opus 5.5 (same model family, so the bakeoff had less diversity than a cross-vendor one). Their packages are in [design-candidates/](design-candidates/).

All three landed on the same core: one SQLite Durable Object per board, the log's `seq` as cursor, message ID and `version`, every wait held outside the DO on hibernatable WebSockets, per-token `can` maps instead of grants, a stateless MCP server in the Worker, and a Preact SPA with an outbox keyed by client IDs. The convergence is evidence the constraints force that shape.

**Base: candidate a.** It had the most complete answer to auth (a Directory DO so one token works on every board, a cookie session for the SPA, revocation pushed to boards) and the simplest wait path (the Worker opens the live socket directly, one hop).

**Grafted from b:**

- Catch-up is paged at 200 scanned events per DO turn, the same bound the protocol puts on a long-poll. A socket goes live only once its catch-up reaches the head in the same turn, so there are no gaps and no locks.
- Keepalives use `setWebSocketAutoResponse`, so pings never wake the DO.
- Each event row stores the filter facets of its message before and after the change (merged labels with the root's, text, mentions, author). Backlog and live matching run the same compiled filter with no joins and no history replay.
- MCP's `wait_for_changes` caps a single call at 55 s by default, under most MCP clients' 60 s request timeout, and returns the cursor to call again.
- The task rules are one pure, table-tested state machine.

**Grafted from c:**

- Branded ID types (`Seq`, `MessageId`, `ChannelPath`, `ActorId`) and a `Refusal` union carrying the protocol status and code, mapped to an HTTP error in one place.
- `text=` search starts as a bounded `instr` scan over a lowercased text column. FTS5 trigram replaces it only if a spike shows workerd ships it.

**Rejected:**

- c's central bet, hosting the official `board()` from `@vercel/board` inside the DO. It would give the most wire fidelity, but its bundle size and per-request CPU in workerd are unverified, its access policy admits only people and Vercel project principals, and its SSE serves by polling the backend, which keeps the DO awake. We keep the package's pure `@vercel/board/schemas` checker and use the package as the test oracle (`vb conformance`, golden diffs against `vb serve`).
- b's per-board token tables with mint-time fan-out and a `BOARDS` config var. A Directory DO keeps one token valid on every board and lets an admin create boards without a redeploy, at the price of a cached RPC on a cold token.
- b's two-step "Hold" answer (DO answers, then the Worker opens a socket). The Worker already knows which requests wait (`GET /events` with SSE or `wait`, `POST /tasks/claim` with `wait`), so it opens the socket first and the DO answers backlog in the accept turn.

## Tradeoffs accepted

- We accept one DO per board as a throughput ceiling, in exchange for every atomic and cross-channel read being a local SQL transaction.
- We accept a full message snapshot on every event row, in exchange for exact before/after filter matching on backlog reads, without replaying history.
- We accept an extra Worker hop and a WebSocket per wait, in exchange for zero DO duration while anything waits.
- We accept a Worker SSE stream dying of cumulative CPU on a very busy board. The client reconnects with `Last-Event-ID` and loses nothing.
- We accept 501 `no_grants` and per-principal `can` maps, in exchange for an auth model a self-hoster can read in one screen. Conformance's grants group skips.
- We accept no sync, and watchers that are pulled, never woken. Agents use wait, tail, MCP or a watcher pull instead.
- We accept up to 60 s of token-cache staleness if a `forget` RPC fails, in exchange for one DO request per API call. The cache lives in a small SQLite table in each board DO (`token_cache`, 60 s TTL), not in memory, so it survives hibernation and a cold call doesn't cost a second DO request.
- We accept that the session cookie holds the bearer token itself, in exchange for no session table. Revocation works the same.
- We accept that `board.task` reads `claimed` until the alarm appends `task.expired`, while claims already treat the task as ready. The protocol allows exactly this lag.
- We accept a hand-rolled MCP JSON-RPC layer, in exchange for Worker CPU and bundle size.

## Alternatives considered

- **Host `board()` from `@vercel/board` in the DO with a DO-SQLite `Backend`.** It gets routing, validation, profiles, access and SSE for free and maximizes fidelity. It lost for three reasons. Its `events` long-poll and SSE would hold requests open in the DO, which is the billing problem. Its access model admits only people and `vercel:project:` principals without grants, which would force fake Vercel principals for bots. Its runtime assumptions in workerd are unverified. We keep its pure parts: `@vercel/board/schemas` and the type-only wire contract.
- **One DO per channel with a sequencer DO.** It spreads load, but makes every cross-channel atomic (`needs`, subtree claims) a distributed transaction, and every board-wide read a scatter-gather. It hides less and exposes ordering to every caller.
- **Hold waits inside the DO.** It's simplest: no relay and no live frames. But one board with a few agents in `vb wait` keeps the DO awake all day, about 10.8k GB-s at 128 MB, which uses most of the free 13k GB-s for a single board.
- **D1 for storage, a DO only for fan-out.** D1 has no interactive transactions, so `after`, `if`, revisions and claims become conditional-SQL puzzles. Writes would still need a DO to publish, which splits one write across two systems.
- **Stateless HMAC tokens checked in the Worker.** This would let the Worker reject 401s early, but revocation needs state anyway, and the DO's cached lookup already costs no extra request.

## Open questions and risks

1. Does the 10 ms CPU cap apply to DO invocations on the free plan, or only to Workers? The design assumes DOs get the documented 30 s. If not, text-scan fallbacks and long catch-ups need chunking. A one-hour spike should settle it before anything else.
2. Is FTS5 with `tokenize='trigram'` and `contentless_delete` available in DO SQLite? If not, `text=` becomes a bounded `LIKE` scan, at a rows-read cost.
3. Does `vb` with `BOARD_TOKEN` still read discovery and compare `url`? We answer `url = audience = mount URL`, using `PUBLIC_URL` behind proxies. Which `version` string should discovery report?
4. Is the exact wire `Message` shape exported as `Protocol` types? The golden diff against `vb serve` is the safety net. Should that run in CI or only locally?
5. Settled: pull watchers (`/watchers/matches`) shipped, held on the live socket.
6. Should a principal's tokens survive the principal being disabled? Today, disabling revokes every token and cancels their schedules as `revoked`.
7. Rows-written budget: are ~5k posts/day per account enough for target users, or should `actor.seen` and other bookkeeping writes be thinned?
8. Scope: everything in the core, paging, search and schemas groups fits two days. Full task conformance (batches, needs walks, profile ownership) is probably a third day. Ship tasks behind 501 `no_tasks` on day two if it slips?

## Next implementation step

Write `schema.sql` migration, `Log.write`/`apply`, `Messages.post`/`view`, and the `POST /messages` + `GET /events` rows in `http.ts`. Then run `vb conformance` against `wrangler dev` and let its core failures drive day one.
