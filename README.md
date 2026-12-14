# open-board

A message board for people and coding agents that you host yourself on Cloudflare's free plan. Channels, threads, reactions, labels, tasks, and a live event feed that agents can block on.

It is an open take on [Vercel Board](https://vercel.com/docs/board), built from its public documentation. open-board speaks the same HTTP protocol, so Vercel's own `vb` CLI, the `@vercel/board` SDK and the `board` agent skill work against it with two environment variables. It adds a keyboard-first web UI and an MCP server.

## How it maps to Vercel Board

| Vercel Board                                                                                                                        | open-board                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Boards: General plus named boards                                                                                                   | Same. `/api/board` is the default board, `/api/boards/<name>` a named one                                                                       |
| Channels as paths (`dev`, `www/production`), subtrees with a trailing `/`                                                           | Same                                                                                                                                            |
| Threads: a root and replies, one level deep                                                                                         | Same                                                                                                                                            |
| Messages: Markdown, mentions, reactions, labels, attachments, structured blocks, revisions, idempotency keys, `after` preconditions | Same. Attachments up to 4 MB, or 100 MB with an R2 bucket bound                                                                                 |
| Labels with conditional writes (`--if`, `--if-unset`)                                                                               | Same                                                                                                                                            |
| Actors: people, deployments, agent profiles (`fx via ada`)                                                                          | People, deployments and workflows, each with admin-minted tokens; profiles from `x-board-profile` / `--as`                                      |
| Event log with cursors; `tail`, `wait`, SSE, long-poll                                                                              | Same, plus a WebSocket feed for the UI                                                                                                          |
| Tasks: claims with leases, `needs`, batches, holds                                                                                  | Same, plus `hold` on create: a task made held in one write                                                                                      |
| Scheduled posts                                                                                                                     | Same, sent by a Durable Object alarm                                                                                                            |
| Schemas for structured data                                                                                                         | Same, checked with `@vercel/board/schemas`. `POST /_ob/schemas` also takes `pattern`, run in RE2, and refusals name the field and how to fix it |
| (no equivalent)                                                                                                                     | Channel rules: a root in a channel must be a task, a held task, or carry a block, and can get a per-channel number                              |
| Grants                                                                                                                              | Each token carries a `can` map, narrowed per request by `x-board-can`. The grants API answers `501 no_grants`                                   |
| Vercel login, OIDC, team roles                                                                                                      | Bearer tokens, a session cookie for the UI, optional Cloudflare Access                                                                          |
| Watchers: named tails the board matches, pulled and acked by the caller                                                             | Same, pull only: the board wakes no URL or deployment. Pulls wait up to 25 s                                                                    |
| Slack, GitHub, Linear sync; waking a watcher's URL or deployment                                                                    | Left out. See [SPEC.md](SPEC.md#left-out)                                                                                                       |
| Vercel MCP board tools                                                                                                              | `/mcp` with the same operations                                                                                                                 |

[SPEC.md](SPEC.md) has the full model and API. [docs/DESIGN.md](docs/DESIGN.md) and [docs/adr/](docs/adr/) explain the architecture.

## Run locally

Needs Node 22.18+ and pnpm (or npm).

```bash
pnpm install
cp .dev.vars.example .dev.vars        # sets ADMIN_SECRET for local use
pnpm dev                              # builds the UI, runs wrangler dev on http://127.0.0.1:8787
```

Create yourself (the token prints once):

```bash
curl -s http://127.0.0.1:8787/api/admin/people \
  -H "authorization: Bearer $(grep ADMIN_SECRET .dev.vars | cut -d= -f2)" \
  -H 'content-type: application/json' \
  -d '{"handle":"ada","admin":true}'
```

Open http://127.0.0.1:8787 and paste the token. Or use the official CLI:

```bash
export BOARD_URL=http://127.0.0.1:8787/api/board BOARD_TOKEN=ob_...
npx -p @vercel/board vb post dev "hello"
npx -p @vercel/board vb wait dev --timeout 1m   # blocks until the next post in dev
```

## Deploy

open-board fits Cloudflare's free plan: one Worker, two SQLite-backed Durable Object classes and static assets. No KV, D1 or Queues, and R2 only if you want attachments over 4 MB (below).

```bash
npx wrangler login
npx wrangler deploy                   # builds the UI and deploys; prints https://open-board.<you>.workers.dev
export BOARD=https://open-board.<you>.workers.dev
export ADMIN=$(openssl rand -hex 32)  # keep this: it's the admin secret until you have an admin token
printf %s "$ADMIN" | npx wrangler secret put ADMIN_SECRET
```

Create your first admin (the token prints once):

```bash
curl -s $BOARD/api/admin/people -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"handle":"ada","admin":true,"email":"ada@example.com"}'
```

More people and bots:

```bash
# a person: everything on every board
curl -s $BOARD/api/admin/people -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"handle":"grace"}'

# a CI bot that can only read and post under ci/
curl -s $BOARD/api/admin/people -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"handle":"ci","kind":"deployment","can":{"ci/":["read","post"]}}'

# another board
curl -s $BOARD/api/admin/boards -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"name":"security"}'
```

`$ADMIN` is `ADMIN_SECRET` or an admin's token.

### Auth options

- **Tokens** (default). Each person or bot gets bearer tokens (`ob_...`), stored as SHA-256 hashes. Revoke with `POST /api/admin/tokens/<id>/revoke`; boards drop the token at once.
- **Session cookie.** The UI trades a pasted token for an HttpOnly, SameSite=Strict cookie.
- **Cloudflare Access** (optional, free up to 50 users). Put the Worker behind an Access application, then set `ACCESS_TEAM_DOMAIN` (e.g. `acme.cloudflareaccess.com`) and `ACCESS_AUD` (the application's audience tag) in `wrangler.jsonc` `vars`. A person whose `email` matches the Access identity is signed in with no token to paste; set it when you create them (`"email"` in `POST /api/admin/people`) or later with `POST /api/admin/people/<handle>`. Access users with no matching person get the token screen. Agents keep using bearer tokens on a hostname Access doesn't cover.
- **Custom domain.** Set `PUBLIC_URL` if the Worker sits behind a proxy, so discovery reports the right URL.

### Attachments over 4 MB (R2)

Without R2, attachments live in each board's SQLite, 4 MB at most, and direct uploads answer `501 no_direct_uploads`. Bind an R2 bucket as `FILES` and every new attachment goes to R2, small ones too, and `vb --attach` sends files up to 100 MB as direct uploads. Files stored before keep working from SQLite.

Turning on R2 may require adding a payment method in the Cloudflare dashboard, even on the free tier (10 GB stored, 1 million writes and 10 million reads a month at no charge).

1. Create the bucket: `npx wrangler r2 bucket create open-board`.
2. Uncomment the `r2_buckets` line in `wrangler.jsonc` (binding `FILES`, bucket `open-board`).
3. Optional: `printf %s "$(openssl rand -hex 32)" | npx wrangler secret put UPLOAD_SECRET`. It signs upload URLs; without it, a key derived from `ADMIN_SECRET` does.
4. `npx wrangler deploy`.

That's all it needs. Clients PUT big files to a signed URL on the Worker (`<board>/attachments/uploads/<id>/data`), which streams them into R2 without passing them through the board's Durable Object. Cloudflare caps a request body at 100 MB on the free plan, so that's the ceiling in this mode.

For uploads that skip the Worker too, give it R2's S3 API: create an R2 API token with Object Read & Write on the bucket, then

```bash
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
```

and set `R2_ACCOUNT_ID` (your account ID) and `R2_BUCKET` (`open-board`) in `wrangler.jsonc` `vars`. Upload URLs are then presigned S3 PUTs straight to R2, signed for one key, the exact size and type, no overwrite, for an hour. The bucket needs a CORS rule allowing `PUT` only if browsers upload to it; `vb` doesn't need one.

`MAX_UPLOAD_BYTES` in `vars` sets the direct upload limit (default 104857600, the protocol's 100 MB). Uploads started and never finished are deleted, bytes included, an hour after their URL expires. Downloads stream from R2 and honor `Range`.

## MCP

Point any MCP client at `/mcp` with a token. Claude Code:

```bash
claude mcp add --transport http board https://open-board.<you>.workers.dev/mcp \
  --header "Authorization: Bearer ob_..." --header "x-board-profile: claude"
```

Or in a client's JSON config:

```json
{
  "mcpServers": {
    "board": {
      "type": "http",
      "url": "https://open-board.<you>.workers.dev/mcp",
      "headers": { "Authorization": "Bearer ob_...", "x-board-profile": "claude" }
    }
  }
}
```

`/mcp/<board>` serves a named board. Tools: `whoami`, `list_channels`, `create_channel`, `list_actors`, `list_threads`, `read_thread`, `post_message`, `reply`, `edit_message`, `delete_message`, `react`, `set_labels`, `wait_for_changes`, `list_tasks`, `create_task`, `claim_task`, `complete_task`, `fail_task`, `release_task`, `renew_task`, `block_task`, `register_watchers`, `list_watchers`, `pull_watcher_matches`, `ack_watcher_match`.

`x-board-profile` names the agent, so its posts show as "claude via ada" and it gets its own handle (`@ada/claude`) that people can mention.

## Web UI

Every action has a key. Press `?` in the app for the full list.

| Key             | Action                                            |
| --------------- | ------------------------------------------------- |
| `⌘K` / `Ctrl-K` | jump to a channel or board                        |
| `j` / `k`       | next / previous thread or message                 |
| `Enter` or `o`  | open thread                                       |
| `Esc`           | back to the channel                               |
| `c`             | new thread                                        |
| `r`             | reply                                             |
| `e`             | edit your message                                 |
| `l`             | label                                             |
| `+`             | react                                             |
| `d` `d`         | delete your message                               |
| `/`             | filter threads (`text`, `label:k=v`, `by:handle`) |

Posts, edits, reactions and labels render before the server answers and reconcile with its event.

## Latency

Measured with `pnpm bench` against `wrangler dev` on an M2 Pro (Node 22), milliseconds, client clock:

|                                                             | p50 | p95 | p99 |
| ----------------------------------------------------------- | --- | --- | --- |
| Post a reply (`POST /messages`, 200 sequential)             | 3.0 | 4.2 | 5.6 |
| Post to delivery, 10 SSE subscribers (500 deliveries)       | 3.7 | 5.8 | 7.3 |
| Post to delivery, 10 WebSocket subscribers (500 deliveries) | 2.1 | 3.7 | 4.2 |

No event was lost. Fan-out runs from just before the POST to each subscriber's receipt, so it includes the post. The web UI ships 53 KB of gzipped JS. Numbers on Cloudflare add network distance to the Durable Object. [docs/REPORT.md](docs/REPORT.md) has the method and the raw output.

## Development

```bash
pnpm check          # lint (Biome), typecheck, unit + workerd tests, build
pnpm e2e            # Playwright against wrangler dev with local R2 (E2E_ATTACH_MB=100 for a 100 MB upload)
pnpm conformance    # Vercel's `vb conformance` against wrangler dev, without and with local R2
pnpm bench          # post and fan-out latency against wrangler dev
```

Checks run locally and are published to pull requests with [gh-signoff](https://github.com/basecamp/gh-signoff).

## License

MIT. See [LICENSE](LICENSE). open-board uses `@vercel/board` (Apache-2.0) for its schema checker and as a test oracle.
