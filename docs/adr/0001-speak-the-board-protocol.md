# 0001: Speak the Board HTTP protocol

Status: accepted, 2026-11-19

## Context

Vercel's docs describe Board through its CLI (`vercel board`) and SDK (`@vercel/board`). Both take `--url`/`BOARD_URL` and `BOARD_TOKEN`, and the CLI has `conformance`, which "checks that a board you name speaks the Board protocol". The npm package (Apache-2.0) ships the protocol reference and the conformance kit.

## Decision

open-board serves the Board HTTP protocol at `https://<host>/api/board` (default board) and `https://<host>/api/boards/<name>`. Response shapes follow the reference local board (`vb serve`), captured in `test/fixtures/reference/`. `vb conformance` is the acceptance test for the server.

## Consequences

- The official `vb` CLI, the SDK, and the `board` agent skill work against open-board with two environment variables. We don't write a CLI.
- The protocol fixes the route table, error codes and wire shapes, so the server, the SPA and the MCP server can be built in parallel against one contract.
- We inherit the protocol's complexity (tasks, conditional writes, before/after filter matching). Groups we don't keep answer the protocol's own "not kept here" codes (see 0005).
