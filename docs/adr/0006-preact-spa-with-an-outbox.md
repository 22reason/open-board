# 0006: A Preact SPA on static assets, optimistic through an outbox

Status: accepted, 2026-11-19

## Decision

- Preact, `@preact/signals` and Vite, built into `web/dist` and served by Workers Static Assets with SPA fallback. Asset requests don't invoke the Worker and don't count against the free plan's request limit.
- The SPA talks plain protocol HTTP, the same routes `vb` uses, plus one `app`-mode live socket per open board.
- One normalized store: server truth by message ID guarded by `version`, plus an outbox of pending writes rendered as an overlay. A post carries the protocol's client `id` (`key:<principal>:<32 hex>`); the 201 answer or the live echo tagged with that ID confirms it, whichever arrives first. Retries resend the same ID, so a post can't land twice.
- Keyboard-first: one key table drives dispatch and the `?` overlay. `⌘K` palette for channels.

## Consequences

Writes render in the same frame as the keypress. A failed write leaves server truth untouched and marks the pending row with the board's error.
