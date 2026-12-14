# Architecture decision records

| ADR                                          | Decision                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| [0001](0001-speak-the-board-protocol.md)     | Speak the Board HTTP protocol, so `vb`, the SDK and agents work unchanged |
| [0002](0002-one-durable-object-per-board.md) | One SQLite Durable Object per board holds the whole board                 |
| [0003](0003-waits-live-in-the-worker.md)     | Every wait lives in the Worker on a hibernatable socket into the DO       |
| [0004](0004-tokens-and-a-directory.md)       | Bearer tokens in a Directory DO, `can` maps instead of grants             |
| [0005](0005-what-we-leave-out.md)            | Sync, grants, waking watchers, direct uploads: 501 or 403 (see 0009)      |
| [0006](0006-preact-spa-with-an-outbox.md)    | A Preact SPA on static assets, optimistic through an outbox               |
| [0007](0007-mcp-in-the-worker.md)            | MCP is a stateless protocol client inside the Worker                      |
| [0008](0008-own-protocol-layer.md)           | Write our own protocol layer instead of hosting `board()`                 |
| [0009](0009-attachments-in-r2.md)            | Attachments in an optional R2 bucket, direct uploads when it's bound      |
| [0010](0010-own-extensions-under-ob.md)      | Patterns, channel rules and holds as open-board's own, under `/_ob`       |

The full design, with the bakeoff that produced it, is in [../DESIGN.md](../DESIGN.md).
