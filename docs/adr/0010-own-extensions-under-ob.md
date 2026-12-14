# 0010: Patterns, channel rules and holds as open-board's own

Status: accepted, 2026-11-20.

## Context

A board that keeps an inbox for a person wants three things Board doesn't give. Its schemas can say "one line" or "no 'see the details'" only with `pattern`, which `POST /schemas` refuses, and Vercel's conformance kit tests that refusal. Nothing makes a schema unavoidable: a block is checked when it is there, and a root without one goes. And a task held for a person is made in two writes, create then block, so a crash between them leaves it ready for good.

## Decision

- Routes that differ from the protocol live under `/_ob`, next to `/_ob/live`: `POST /_ob/schemas` (with `pattern`), `GET|POST /_ob/rules`, `POST /_ob/rules/delete`. The protocol's own routes answer as before, so `vb conformance` passes unchanged.
- Fields the protocol doesn't have are optional and change nothing when absent: `hold` on `POST /tasks` and batch items. `vb` doesn't send it; the MCP server does.
- A pattern must stay inside a write's 10 ms CPU budget, and workerd's regex engine backtracks with no fallback. open-board runs patterns in re2js, a port of RE2, whose time is linear in the text, compiled once per schema. A static check for backtracking came first, and each review found patterns it let through, so the guarantee now comes from the engine. Registration refuses what RE2 can't parse (lookarounds, backreferences), bracket syntax the two engines read differently (`[]`, `[:`), patterns whose DFA is too big to cache, found by building the DFA with re2js's own `step`, and schemas whose patterns cost too much to compile or to set up on a first check, or that have more than 12 different patterns, which bounds a warm check (see SPEC.md). That reads re2js internals, so re2js is pinned to one version and an upgrade that moves them fails registration and the tests. Only admins register schemas.
- `board.number` is a label the board writes in the `message.posted` event that posts the root, counted in `channel_numbers`, a projection of those events. The log stays the source of truth.

## Consequences

- A schema with `pattern` registers on open-board, not on Vercel's hosted Board.
- Lookarounds and backreferences are refused, and so are bounded repeats that blow up a DFA (`x.{0,1000}y`). RE2's `\s` and `.` differ from ECMAScript's (SPEC.md). Registration and a pattern's first check must each fit a write's 10 ms of CPU, since on the free plan a write over it fails with 1102, and a Durable Object that hibernates pays the first check again when it wakes. A clear refusal at registration beats posts that fail now and then. So a schema's automata are capped at 400,000 build steps, and open-board runs each top-level alternative of a pattern as its own automaton, which keeps a list of phrases small. bb.ask@1's vague-wording pattern is written flat for that: as one group it was 7 million steps, as alternatives about 200,000 for the whole schema. The limits are per schema: a message whose blocks name many pattern schemas pays each one's first-check setup. re2js adds about 280 KiB to the Worker, 64 KiB gzipped.
- Rules check writes from when they are set. Roots made before keep their shape until someone edits them.
