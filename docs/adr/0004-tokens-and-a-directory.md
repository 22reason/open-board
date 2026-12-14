# 0004: Bearer tokens in a Directory DO, `can` maps instead of grants

Status: accepted, 2026-11-19

## Context

Vercel's board authenticates with Vercel OIDC tokens and decides access with grants that name Vercel users, projects, GitHub repositories and OIDC issuers. A self-hosted board on Cloudflare has none of those.

## Decision

- A `Directory` DO (one per deployment) holds principals, SHA-256 token hashes and the list of boards. Tokens are `ob_` plus 32 random base62 characters, shown once.
- The board DO authenticates each request: bearer token, or the `ob_session` cookie the SPA gets from `POST /api/auth/session` (HttpOnly, SameSite=Strict, Origin check on writes), or a Cloudflare Access JWT when `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set. Lookups are cached 60 s; revoking calls `forget(hash)` on every board, which drops the cache entry and closes that token's sockets.
- A principal's access is its `can` map (`{ "*": "all" }` or e.g. `{ "ci/": ["read","post"] }`), narrowed by the protocol's `x-board-can`. Profiles come from `x-board-profile`.
- `ADMIN_SECRET` (a Wrangler secret) bootstraps the first admin. Admin routes live under `/api/admin/*`.

## Consequences

- A self-hoster reads the whole access model in one screen. One token works on every board.
- The grants API answers `501 no_grants`, which conformance reports as "not kept here".
- Rejected: per-board token tables (minting fans out to every board, boards fixed in config), and stateless HMAC tokens (revocation needs state anyway).
