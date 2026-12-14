# 0002: One SQLite Durable Object per board

Status: accepted, 2026-11-19

## Context

The protocol needs one ordered log per board. Cursors are positions in it, and `after`, `revision`, label `if`, claims and task `needs` are check-and-write atomics that can span channels. Reads span channels too: subtrees, `GET /threads` without a channel, the board-wide event feed. The free plan offers SQLite-backed Durable Objects, D1 and KV.

## Decision

Each board is one Durable Object (`idFromName("board:" + name)`) with SQLite storage. It holds the log, the projections derived from it, tasks, schedules, schemas and attachment bytes (1 MiB chunks, 4 MB per file). `events.seq` is the cursor, the ID of each posted message, and the clock for `version`. All writes go through one synchronous transaction (`transactionSync`), so the DO's single thread serializes every race the protocol names.

## Consequences

- Cross-channel reads are SQL over one database. Atomics are check-then-append with no locks.
- One board's throughput is one DO's, thousands of small writes a second, far above a team's rate.
- Rejected: a DO per channel with a sequencer (distributed transactions for `needs`, scatter-gather reads), and D1 for storage (no interactive transactions, so the races become conditional-SQL puzzles, and writes would still need a DO to publish).
