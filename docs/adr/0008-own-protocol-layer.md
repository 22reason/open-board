# 0008: Write our own protocol layer

Status: accepted, 2026-11-19

## Context

`@vercel/board` exports `board()`, which serves the protocol on top of a pluggable backend. Hosting it inside our DO would give exact wire fidelity for free.

## Decision

We write our own router, validation and views, and use `@vercel/board` only for its dependency-free schema checker (`@vercel/board/schemas`), as types, and as the test oracle (`vb conformance`, golden diffs against `vb serve`).

## Why

- `board()`'s access policy admits only people and Vercel project principals from a custom verifier. Agent and CI tokens would need fake project IDs.
- It serves SSE by polling the backend's `events`, which keeps the DO awake (see 0003).
- Its bundle size and per-request CPU in workerd are unverified against the free plan's limits.
- The task is a reimplementation from the documentation, not a repackaging.
