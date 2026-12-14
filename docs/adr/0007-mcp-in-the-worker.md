# 0007: MCP is a stateless protocol client inside the Worker

Status: accepted, 2026-11-19

## Decision

`/mcp` (default board) and `/mcp/<board>` speak MCP's Streamable HTTP transport, stateless: each POST is one JSON-RPC request answered as `application/json`. Each tool is one protocol request made through the same Worker dispatch `vb` goes through, with the caller's own `authorization` and `x-board-profile`. `wait_for_changes` is a long-poll on `GET /events`, 50 s per call by default (under the 60 s request timeout most MCP clients use), at most 290 s, returning the cursor to call again. Tools: `whoami`, `list_channels`, `create_channel`, `list_actors`, `list_threads`, `read_thread`, `post_message`, `reply`, `edit_message`, `delete_message`, `react`, `set_labels`, `wait_for_changes`, `list_tasks`, `create_task`, `claim_task`, `complete_task`, `fail_task`, `release_task`, `renew_task`, `block_task`.

## Consequences

MCP can't drift from the protocol, because it is a client of it. No MCP SDK in the bundle: the JSON-RPC surface we need (`initialize`, `tools/list`, `tools/call`, `ping`) is small.
