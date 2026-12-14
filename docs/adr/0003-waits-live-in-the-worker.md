# 0003: Waits live in the Worker

Status: accepted, 2026-11-19

## Context

Most board traffic waits: SSE streams for 280 s, long-polls up to 300 s, `tasks claim --wait`, open SPA tabs. A Durable Object holding a request is awake and billed for duration. The free plan gives 13,000 GB-s a day, and one 128 MB DO awake all day uses about 10,800. Workers bill CPU (10 ms per invocation on free), not wall time. A DO with only hibernatable WebSockets attached sleeps for free.

## Decision

The DO never holds a request. The Worker holds every wait and listens on a hibernatable WebSocket into the DO (`<mount>/_ob/live?mode=sse|poll|app`). On accept, the DO authenticates, sends backlog (200 scanned events per turn), and from then on pushes pre-rendered frames when a write commits. Pings use `setWebSocketAutoResponse` and never wake the DO. The SPA connects its socket straight through the Worker in `app` mode.

## Consequences

- Any number of idle waiters costs no DO duration.
- Each wait costs one Worker request and one DO request. Frames are rendered once in the DO, so the Worker only copies bytes.
- A very busy SSE stream can exhaust its Worker invocation's 10 ms CPU. The client reconnects with `Last-Event-ID` and loses nothing.
