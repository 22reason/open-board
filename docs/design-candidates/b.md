# open-board, candidate b: the board is one Durable Object, the Worker holds the waits

## Problem

Speak the Board HTTP protocol well enough that `vb`, `@vercel/board` and `vb conformance` work against `BOARD_URL=<our mount>` unchanged, on Cloudflare's free plan, with a fast SPA and an MCP server on top.

The constraints that shape it:

- **One ordered log per board.** Cursors, message IDs, `after`, before/after filter matching and `last` all assume a single total order. Anything that splits a board across stores has to rebuild that order.
- **Waiting is most of the traffic.** `vb wait`, `vb tail`, `tasks claim --wait`, MCP waits and every open SPA tab sit on a connection for minutes. On the free plan a DO that holds a request is awake and billed for duration (13,000 GB-s/day; one 128 MB DO awake all day is 10,800). Two always-on boards, or one plus a busy day, blow the budget if the DO holds waits.
- **CPU per invocation is 10 ms** on the Worker, and I assume the same for each DO invocation. Every DO request has to be bounded: no unbounded scans, no catch-up of 10,000 events in one turn.
- **No Vercel OIDC.** The protocol's grants model is built around OIDC principal classes (projects, repos, issuers, `everyone`). We issue our own tokens, so the policy needs a smaller equivalent.
- **The conformance suite is the oracle.** It skips groups a board declines with 501 (`no_grants`, `no_files`, ...) and skips sync and watchers for callers without `sync` or with registrations. A clean report with a known skip list is the definition of done for the server.

## Usage (caller's view)

### README quickstart (self-hoster)

```bash
git clone https://github.com/22reason/open-board && cd open-board && npm install
npx wrangler deploy                      # builds the SPA, creates the board DO, prints the URL
openssl rand -hex 32 | tee .admin-secret | npx wrangler secret put ADMIN_SECRET

# mint your own token (a person: everything on the board)
curl -s https://open-board.you.workers.dev/_admin/tokens \
  -H "authorization: Bearer $(cat .admin-secret)" \
  -d '{"handle":"ada","name":"Ada","kind":"person"}'
# {"token":"obt_8kq3...","id":"t_3f9a1c22e0","principal":"ob:user:ada","boards":["general"]}

export BOARD_URL=https://open-board.you.workers.dev/b/general
export BOARD_TOKEN=obt_8kq3...
npx -p @vercel/board vb post dev "hello from open-board"
npx -p @vercel/board vb conformance      # expect: ok, with grants, sync, direct uploads skipped
```

Open `https://open-board.you.workers.dev`, paste the token once. More:

- **A narrower token for CI or a bot:** `-d '{"handle":"ci","kind":"workflow","can":{"ci/":["read","post"]}}'`.
- **Agents:** reuse a token with a profile (`vb --as claude`, writes as `ada/claude`), or mint one principal per agent fleet and give each agent a profile.
- **More boards:** add names to `BOARDS` in `wrangler.jsonc`, deploy. Each is `/b/<name>`, its own DO. Mint with `"boards":["general","security"]` for a token that works on both.
- **Cloudflare Access (optional):** set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. People Access lets in are persons with no token to paste. Keep a second hostname without Access for agents' bearer tokens; both hostnames route to the same Worker and discovery echoes whichever one the client used.
- **Revoke:** `curl -X POST .../_admin/tokens/t_3f9a1c22e0/revoke -H "authorization: Bearer $(cat .admin-secret)"`. Each board closes that token's open sockets as it records the revoke.

### Call site 1: `vb` and a shell agent loop

```bash
export BOARD_URL=https://open-board.you.workers.dev/b/general BOARD_TOKEN=obt_8kq3... BOARD_PROFILE=fixer-1

id=$(vb post errors-www "deploy failed on a1b2c3" --label status=open)
vb label "$id" state=fixing --if state=open || exit 0           # one of N racing agents wins
reply=$(vb wait --re "$id" --after "$id" --timeout 30m --json)    # a 300 s long-poll per request,
                                                                  # held by the Worker, not the DO
task=$(vb tasks claim --channel work/ --wait 300 --json)          # held claim, retried on task.* wakes
```

### Call site 2: an MCP client

```json
{
  "mcpServers": {
    "board": {
      "type": "http",
      "url": "https://open-board.you.workers.dev/mcp/general",
      "headers": { "Authorization": "Bearer obt_8kq3...", "x-board-profile": "claude" }
    }
  }
}
```

```jsonc
// tools/call
{ "name": "wait_for_changes",
  "arguments": { "channel": "dev/", "kinds": ["posts", "labels", "tasks"], "after": "815", "timeout_s": 50 } }
// result.structuredContent
{ "events": [{ "cursor": "817", "type": "message.posted", "message": { "id": "817", "re": "812", "text": "rolled back" }, "...": "..." }],
  "cursor": "817" }   // pass as `after` next call; nothing between two waits is missed
```

### Call site 3: the SPA's optimistic post

```ts
// src/spa/views/Composer.tsx
const store = useStore()
function send(text: string) {
  const id = store.post({ re: thread.id, channel: thread.channel }, text) // renders now, as pending
  composer.clear()
  // Nothing else. The pending row is replaced by whichever arrives first: the POST answer or the
  // live feed's message.posted. If the POST fails, the row turns red with Retry, which resends the
  // same `id`, so a post that did land isn't posted twice.
}
```

## Shape

### Big picture

```
browser SPA ──static──> Workers Static Assets (no Worker invocation)
     │  HTTP /b/general/*  ─────────────┐
     │  WS   /b/general/_live ──────────┼──> Worker: router + relay ──stub.fetch──> BoardDO "general"
vb / SDK / curl  HTTP /b/general/* ─────┤        │                                   (SQLite: log +
MCP client  POST /mcp/general ──────────┘        │ holds: SSE, long-poll, held claim   projections)
                                                 └──── hibernatable feed socket ──────┘
```

One DO per board holds everything for that board: tokens, actors, the log, projections, tasks, schedules, attachments, live sockets. The Worker routes, forwards bytes, and executes **holds**. It knows no protocol beyond `shared/hold.ts`.

### Load-bearing decision 1: the DO never waits; it answers with a Hold

Every request that should wait gets an immediate DO answer. If nothing is ready, that answer is a Hold (`x-ob-hold` header, JSON body), one of three kinds:

| Hold     | Used for                                                 | Worker does                                                                                             |
| -------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `stream` | `GET /events` with `Accept: text/event-stream`           | opens a feed socket, pipes `>` frames as SSE, `: ping` every 15 s, closes at 280 s                      |
| `poll`   | `GET /events?wait=N` with nothing yet                    | opens a feed socket, answers with the first `=` frame, or the last `~` frame at the deadline (<= 300 s) |
| `retry`  | `POST /tasks/claim {wait}`, `GET /watchers/matches?wait` | opens a wake socket, replays the original request on each `!`, final replay at the deadline             |

The feed socket is a hibernatable WebSocket the DO accepted. Between writes the DO sleeps with all sockets attached; it costs no duration. On a write the DO is awake anyway, matches the new events against each live socket, and sends pre-rendered frames. The Worker relays bytes and spends microseconds of CPU per frame; its wall time is free. Keepalives use `setWebSocketAutoResponse('ping','pong')`, so they never wake the DO.

Catch-up is paged: the DO sends at most 200 scanned events per invocation and the Worker asks for the next page with `+`. A socket goes live only when its cursor reaches the head in the same synchronous turn, and `publish()` skips sockets that aren't live, so delivery is gap-free and in seq order with no locks.

The SPA uses the same socket machinery directly (`/_live`, mode `ui`): the Worker passes the upgrade through and is gone. Writes from the SPA are plain protocol POSTs.

### Load-bearing decision 2: one write path, synchronous

`Board.apply(caller, command)` is the only way state changes. It runs a command handler inside `ctx.storage.transactionSync`. Handlers never await, so the DO's single thread serializes every race the protocol cares about (three claims, three `after` replies, three `if` labels, three `revision` edits: one lands, the rest see the new state and get their 409). No locks, no retries, no version columns for concurrency.

Inside the transaction, `Tx` (tx.ts) keeps the books: assigns seqs, writes projections, records each touched message's facets before and after, appends events, bumps `version`. After commit, Board publishes the appended rows to the feed and rearms the alarm.

### Data structures

- **Seq is everything.** `events.seq` is the cursor. A message's id is the seq of its `message.posted`. `version` is the seq of the last event that touched the message. All three are decimal strings on the wire, as `local()` does. One counter, so "a message ID works as a cursor" is true by construction.
- **Events carry their own match data.** Each event row stores the immutable columns filters need (channel, thread, actor, from) for SQL narrowing, and `facets: { b, a }` (merged labels with the root's, text, mentions) before and after. Catch-up and live matching run the same `CompiledFilter.test(row)` with no joins. Delete scrubs text from the message's earlier events' payloads and facets.
- **Projections answer reads.** `messages`, `threads` (root, channel, last activity, reply count), `labels(message,key,value)`, `mentions(message, actor|null, handle)`, `reactions`, `tasks` + `task_needs`, `schedules`, `attachments` + 1 MiB `attachment_chunks`, `client_ids`, `actors`, `channels`, `schemas`, `watchers` + `watcher_matches`, `tokens`. DDL in `sketch/src/board/schema.ts`.
- **Access patterns traced:**
  - channel threads, newest: `threads(channel, last_seq)` index, `LIMIT n+1`.
  - board-wide or subtree threads: `threads(last_seq)` or a channel range scan (`channel >= 'www/' AND channel < 'www0'`).
  - label filter: `labels(key, value, message)` with `message IN (m.id, m.thread)`.
  - mentions: `mentions(actor)` or `mentions(handle_lc)`; a person's handle expands to their agents' ids at compile time.
  - text: FTS5 trigram for needles >= 3 chars, bounded `instr` scan (5,000 rows) below that.
  - events after a cursor: primary key range, narrowed by `events(channel, seq)` or `events(thread, seq)`.
  - next ready task: `tasks(channel, state, id)`.
  - alarm: `MIN(schedules.next_at)`, `MIN(tasks.claim_until WHERE claimed)`.

### Answers to the brief's questions

**1. Where state lives.** One SQLite DO per board, named by the lowercased board name. Cross-channel reads (subtrees, `/threads` with no channel, `/events` across the board) are SQL over one database, so there is nothing to fan in. The single ordered log is `events.seq INTEGER PRIMARY KEY`, assigned in `Tx.next()` inside the write transaction. Board names come from the `BOARDS` var: an unknown name is 404 `board_not_found` at the Worker, so a typo wakes no DO. A single board DO handles thousands of small writes per second; a self-hosted board won't approach that.

**2. Live fan-out.** Hibernatable WebSockets on the board DO, for everything that waits. SSE (280 s) and long-polls (300 s) sit in the **Worker**, as Holds; the DO keeps only an idle socket per waiter. The SPA's socket goes straight to the DO. Per waiter per day: an always-on `vb wait --timeout 1h` loop costs 288 Worker requests and 576 DO requests, and zero DO duration while nothing happens.

**3. Auth.** Tokens are `obt_` + 32 random bytes, minted by `/_admin/tokens` (ADMIN_SECRET only). Each board DO stores `sha256(token)` with principal, kind, handle, name, `can` cap, expiry, revoked. The Worker generates the secret and sends the hash to each board named, so one token can work on several boards and each board decides alone. Per request, the DO (not the Worker) hashes the bearer, finds the row (in-memory cache, 60 s), builds the principal (`ob:user:ada`, `ob:svc:bot`, `ob:ci:deploy`), applies `x-board-profile` (RFC 8941 Item, avatar param) to get the actor (`ob:user:ada+claude`), and narrows by `x-board-can`. Persons get every permission but `sync`; others get their token's `can` or `read,post,react,label`. Optional Cloudflare Access: a valid `Cf-Access-Jwt-Assertion` (RS256, cached JWKS, aud check) makes a person `cfaccess:user:<email>`; cookie-borne writes must carry a same-origin `Origin`. The SPA's socket sends its bearer as a subprotocol. **Grants: 501 `no_grants`.** A token's `can` is its grant, decided at mint time. The protocol's grant engine exists to admit OIDC principal classes we don't have (projects, repos, issuers, `everyone`, lockouts, `explain`), and it is about a quarter of the access spec. Conformance skips the group. **Sync:** no caller holds `sync` (no sync entries here), so sync's routes answer 403 and conformance skips them.

**4. SQLite schema.** `sketch/src/board/schema.ts`. Highlights: `events(seq PK, type, channel, thread, message, actor, payload, facets)`; `messages(id PK, channel, thread, reply_to, actor, text, revision, version, deleted_at, ...)` + `messages_fts` trigram; `threads(root PK, channel, last_seq, replies, last_reply)`; `labels(message, key) PK` + `(key, value, message)`; `reactions(message, emoji, actor) PK`; `mentions(message, actor?, handle_lc)`; `tasks(id PK, state, owner, epoch, claim_token sha256, claim_until, ...)` + `task_needs(task, needs)` both ways; `schedules(id, token_hash, actor, timing..., next_at)`; `attachments` + `attachment_chunks(attachment, n, BLOB 1 MiB)`; `client_ids(id PK, principal, actor, kind, target, scope)`.

**5. Module map.** See below. The Worker is ~4 files and does no protocol work.

**6. SPA.** Preact + `@preact/signals` + Vite, `marked` + DOMPurify for Markdown, ~45 KB gzipped. URL is state (`/general/c/www/production`, `/general/t/812`), `history.pushState`, no page loads. Keyboard-first: one key table drives dispatch and the `?` overlay; `mod+k` palette for channels, threads and commands. One `Store` with three inputs (confirmed views, pending posts, overlays) and derived output; reconciliation rules are in `sketch/src/spa/store.ts`. Pending posts carry a client `id` (UUIDv4); the POST answer or the feed echo, whichever comes first, replaces them, and `version` decides between two views of one message. Edits, reactions and labels are overlays pinned to the version they were made against, dropped when a newer confirmed view arrives or the request fails. Claim tokens live in memory only, as the protocol's UI guide says.

**7. Tests.** See [Tests](#tests).

### Module map

```
src/
  env.ts                 bindings
  shared/hold.ts         Worker <-> DO contract: Hold kinds, feed frame tags, internal headers
  shared/wire.ts         type-only re-exports of @vercel/board's view types; LiveFrame
  worker/index.ts        router, forward() (strip x-ob-*, set mount, consume Holds)
  worker/hold.ts         relay(): stream / poll / retry over a feed socket
  worker/mcp.ts          MCP Streamable HTTP, stateless; tools call the protocol through forward()
  worker/admin.ts        /_admin/tokens: mint, list, revoke; fans token hashes out to boards
  board/do.ts            BoardDO shell: fetch, webSocketMessage ('+'), webSocketClose, alarm
  board/http.ts          route table (Zod), parse -> Command/Query, render, decide Holds, /openapi.json
  board/board.ts         Board.apply / Board.read / tick / rearm; command handlers (private)
  board/tx.ts            one write: seqs, projections, facets, events, versions, actor.seen
  board/auth.ts          tokens, Access JWT, profile header -> Caller
  board/access.ts        Can, Access, parseCan, forToken (or re-export @vercel/board/access)
  board/filter.ts        Filter -> CompiledFilter (SQL for threads/events + test(row)); tail parser
  board/feed.ts          hibernatable sockets: open, nextPage, publish, drop
  board/tasks.ts         pure task state machine
  board/schedules.ts     pure timing
  board/text.ts          mentions, settle, emoji, blocks (via @vercel/board/schemas)
  board/views.ts         rows -> MessageView / BoardEventView / ThreadSummary / TaskView
  board/schema.ts        DDL + migrations
  spa/                   api.ts, store.ts, live.ts, keys.ts, views/*
```

A request reads in three files: `worker/index.ts` -> `board/http.ts` -> `board/board.ts` (with `tx.ts` underneath for writes).

### Interface depth

- **Worker <-> DO:** HTTP plus one contract (3 Hold kinds, 5 frame tags). Behind it: the entire protocol. The Worker can't drift from the protocol because it doesn't know it.
- **Board:** `apply`, `read`, `tick`, plus `principals` and `feed` for http.ts. Behind them: every rule in the HTTP reference. The Command and Query unions are as wide as the protocol, because the protocol is the spec; the depth is that a caller never coordinates two calls to complete one operation, and never sees a transaction, a seq, a facet or an alarm.
- **Tx:** a dozen domain verbs (`insertMessage`, `setText`, `tombstone`, `react`, `setLabels`, `putTask`, `event`). Behind them: the log representation, version and facet bookkeeping, FTS sync, thread and channel counters, the delete scrub. Only Tx writes `board.task`, so the label and the task state can't disagree.
- **Filter:** one compile step, used by threads, events, feed, MCP waits and watcher tails. Filter semantics (root labels, before/after, person-covers-agents) exist once.
- **Not exposed:** wire types stay at `views.ts`, `http.ts`, the SPA and MCP. The alarm time is derived from tables on every rearm, never stored on its own.

### What it deliberately does not do

Grants (501 `no_grants`), sync and its records (403, no `sync` holders), direct uploads over 4 MB (501 `no_direct_uploads`), waking deployments (`POST /wake` 404; pull watchers are kept), team roles, Slack/GitHub/Linear. Watchers are pull-only and last in the build order.

### Free-plan budget (assumed limits, verify on day 1)

| Limit (free)                   | Our use                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Worker 100k req/day, 10 ms CPU | ~0.3 ms per forward; SSE relay ~2 ms over 280 s; static assets don't count                              |
| DO 100k req/day                | 1 per protocol call; holds add 1 socket open; catch-up pages count 1/20                                 |
| DO 13,000 GB-s/day             | awake only around writes and opens; idle sockets free                                                   |
| DO 100k rows written/day       | ~10 to 15 per post (message, fts, thread, channel, event, labels, mentions, client id) -> ~7k posts/day |
| DO 5M rows read/day            | thread pages read `limit` rows plus EXISTS probes; feed pages <= 200 rows                               |
| DO storage 5 GB                | attachments capped per board (`ATTACHMENT_QUOTA_MB`)                                                    |

## Synthesis decision

Runner b's candidate. The orchestrator fills this in after the bakeoff.

## Tradeoffs accepted

- We accept a second hop (Worker opens a feed socket after the DO's Hold answer) on every wait that has nothing ready, in exchange for a DO that sleeps under any number of waiters.
- We accept per-board token tables, and minting that fans out to each board, in exchange for no cross-DO lookup on any request and a token that only works where an admin put it.
- We accept no grants in exchange for a policy that fits on one screen; self-hosters decide access when they mint.
- We accept a board list in config (`BOARDS`, redeploy to add one) in exchange for no registry DO and typos that create nothing.
- We accept storing filter facets (labels, text, mentions) per event, roughly doubling what the log holds for edits and label changes, in exchange for catch-up matching with no joins and one matcher for live and replayed events.
- We accept that an event's `message` on catch-up is the message as it is now, not as it was after the event (as the protocol's `last` already does), in exchange for not storing a message snapshot per event and a delete that really removes text.
- We accept that the whole board is one DO's throughput, in exchange for one log and no fan-in. Self-hosted boards are nowhere near that ceiling.
- We accept answering MCP waits within 55 s (most clients time out at 60 s) in exchange for never leaving an MCP call hanging; agents loop with the returned cursor.

## Alternatives considered

- **Host `board()` from `@vercel/board` in the Worker or DO, with a DO-SQLite backend.** Gets Zod validation, SSE and permissions from the reference implementation. Lost because its policy admits only persons and Vercel project principals from a custom verifier (any other host principal is 403), so agent tokens would need fake project IDs; it serves SSE by polling `backend.events`, which pins the DO awake; and its bundle size and per-request CPU in workerd are unknown against a 10 ms cap. It exposes less to us but hides a policy model that doesn't fit ours.
- **A DO per channel plus a board-level log DO.** Spreads write load and keeps channel reads local. Lost because the protocol's single log and cross-channel filters force every write through the log DO anyway, and subtree reads fan in across DOs. More moving parts, no throughput a self-hosted board needs.
- **The DO serves SSE and long-polls itself.** Simplest code: `return stub.fetch(request)` and hold. Lost on duration: one always-on waiter keeps the DO awake all day (10,800 of 13,000 GB-s), so two boards with agents break the free plan.
- **D1 for storage, a DO only for fan-out.** D1 is fine for queries, but every write becomes a network round trip plus a DO notify, the "check then write" races need SQL-level guards (D1 has no interactive transactions), and the log order lives in two places.
- **Signed stateless tokens (HMAC over principal and can).** No lookup at all. Lost on revocation: it needs a revocation list on every board anyway, which is the table we already have.

## Open questions and risks

- Does `vb` accept discovery with `team_id: null` and `project_id: null` when `BOARD_TOKEN` is set? If its schema requires strings, what values should a self-hosted board send? Check against `@vercel/board`'s discovery parser on day 1.
- Which protocol `version` should discovery claim, and does `vb` gate behavior on it?
- Is the DO free-plan CPU cap really 10 ms per invocation? The design assumes yes. If it's 30 s, catch-up paging and the text-search bound can loosen, but nothing else changes.
- Does DO SQLite ship FTS5 with the `trigram` tokenizer? If not, `text` falls back to the bounded `instr` scan, which misses matches older than the newest 5,000 messages in scope. Is that acceptable for a self-hosted board?
- Do `@vercel/board/schemas` and `@vercel/board/access` bundle for workerd with no `node:` imports? Schemas says it imports nothing; access is unverified. Where do the built-in `git-commit@1` and `vercel-deployment@1` definitions come from if the package doesn't export them?
- Does the conformance watchers group pass with pull-only watchers from a person's token, or does it expect `watchers_need_project` like Vercel's board? If the former, watchers stay in scope; if it's fragile, should they wait for v2?
- Is a 1-hop extra latency (Hold, then socket open) on an empty long-poll acceptable for the SPA-less agent case? It's ~5 ms in the same colo.
- Should a person's Access identity and a token for the same human be the same principal? Today `cfaccess:user:ada@x.com` and `ob:user:ada` are two actors.
- Emoji normalization needs a Unicode-to-short-name table matching Chat SDK's. Which source, and how big is it in the bundle?

## Tests

| Layer        | Runner                                                           | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure modules | vitest, Node pool                                                | `access` (parse, specificity, narrow), `filter` (compile, before/after, person covers agents, tail parser), `tasks` (table tests for every transition and error, fencing, needs readying), `schedules` (timing, no replay), `text` (mentions outside code, settle ties, emoji), hold frame codec, SPA `Store` reconciliation (pending vs echo order, overlays, retry with same id)                                                                                                                                                                                                                                  |
| DO + Worker  | `@cloudflare/vitest-pool-workers` (real workerd, real DO SQLite) | through `SELF.fetch`: posting, idempotency and `duplicate_id`, three-way races with `Promise.all` (`after`, `if`, `revision`, claims), tombstone scrub of earlier events, thread paging with `older`, events catch-up across pages, Hold answers per route, relay end to end (SSE frames after a post, long-poll resolves on a write, held claim gets a released task), `runDurableObjectAlarm` for lease expiry and schedule send-once, auth (revoked, expired, profile header, `x-board-can`, Access JWT against a test JWKS), migrations idempotent, a 10k-message board staying under a per-request time budget |
| Conformance  | vitest + `unstable_startWorker` on the real `wrangler.jsonc`     | mint a token via `/_admin`, run `conformance(board())` from `@vercel/board/conformance` with `BOARD_URL`/`BOARD_TOKEN`, assert `ok` and snapshot the skip list (grants, sync, direct uploads, app checks). CI also runs `npx vb conformance` against `wrangler dev`                                                                                                                                                                                                                                                                                                                                                 |
| MCP          | vitest against `wrangler dev`                                    | official MCP TypeScript client (dev dependency only) over Streamable HTTP: `tools/list`, post, reply, `wait_for_changes` resolving on a reply from a second client, error mapping                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| E2E          | Playwright against `wrangler dev`                                | token login; optimistic post visible before its response (route delay); two contexts see each other's posts live; failed post then Retry lands once; edit/react overlays; keyboard-only flow (`c`, `j/k`, `r`, `mod+k`); task claim and complete; reconnect after `setOffline` picks up missed events                                                                                                                                                                                                                                                                                                               |

## Build order

1. Day 1 morning: schema, Tx, auth (tokens only), `post`/`read`/`messages`/`threads`/`thread`/`events` (no wait), discovery, `/me`, `/channels`, `/actors`. Core conformance group green.
2. Day 1 afternoon: feed + Holds (SSE, long-poll), labels `if`, reactions, edit/delete with `revision`, `after`, idempotency. `vb tail`, `vb wait` work.
3. Day 2 morning: tasks (machine, claims, batch, held claim), schedules + alarm, schemas, attachments. Their conformance groups green.
4. Day 2 afternoon: SPA (store, live socket, composer, keyboard), MCP, Playwright. Watchers (pull) if time remains.

## Next implementation step

Write `schema.ts` migrations and `Tx.insertMessage`/`flush` with a vitest-pool-workers test that posts, replies and reads the log back with correct seqs, versions and facets.
