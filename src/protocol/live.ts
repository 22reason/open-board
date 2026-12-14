/**
 * The live socket: open-board's one extension to the protocol, and the only way anything
 * waits on a board.
 *
 *   GET <mount>/_ob/live?<the GET /events query>&mode=sse|poll|app
 *   Upgrade: websocket  (+ authorization / cookie, x-board-profile, x-board-can, last-event-id)
 *
 * The DO authenticates and validates exactly as it does GET /events (same parser, same
 * errors as plain HTTP responses instead of a 101), then accepts the socket with the
 * hibernation API. From then on the DO only wakes when a write commits, and pushes each
 * socket the frames below. Nothing ever holds a request open inside the DO.
 *
 * Four consumers, one producer:
 *   sse      Worker relays text verbatim into a `text/event-stream` response (GET /events, SSE)
 *   poll     Worker turns the first `R` frame into the long-poll answer (GET /events?wait=, claim wait)
 *   app      the SPA, straight from the browser (cookie auth); the Worker passes the upgrade through
 *   matches  a held GET /watchers/matches: takes no filters, gets `R` and a close once the caller's
 *            watchers have something to pull (a write matched, or an ack freed a thread's next)
 *
 * The DO renders frames for each mode so the Worker never parses JSON on the hot path.
 */

import type { WireEvent, WireId } from './wire'

export type LiveMode = 'sse' | 'poll' | 'app' | 'matches'

export const LIVE_PATH = '/_ob/live'

/** sse mode: every WebSocket message is a ready-to-write chunk of the SSE body. */
export type SseChunk = string // ': connected\n\nid: 812\n\n' | 'id: 813\nevent: board\ndata: {...}\n\n' | 'id: 814\n\n'

/**
 * poll mode:
 *   'C' + cursor           the last cursor examined without a match: sent once in the accept turn
 *                          after the backlog scan (so a long-poll that times out with nothing new
 *                          still answers a cursor that never rescans), then after every commit
 *                          that didn't match
 *   'R' + JSON body        `{ events, cursor }`, the whole long-poll answer; the DO closes after it
 * A poll socket whose backlog already matches gets its `R` in the accept turn.
 */
export type PollFrame = `C${string}` | `R${string}`

/** app mode: JSON frames for the SPA. */
export type AppFrame =
  | { t: 'start'; cursor: WireId }
  /** `post` is the caller's own client id for a message.posted it wrote: the optimistic echo key. */
  | { t: 'event'; event: WireEvent; post?: string }
  /** Commits the caller can't see still move its cursor. */
  | { t: 'tick'; cursor: WireId }
  /** The DO is closing the socket. `reauth`: every 10 minutes, so revocation and access changes bite. */
  | { t: 'bye'; reason: 'reauth' | 'revoked' | 'board_deleted' }

/** Worker side: the timing the protocol promises, kept out of the DO. */
export const SSE_MAX_MS = 280_000
export const SSE_PING_MS = 15_000
export const POLL_MAX_S = 300
export const APP_REAUTH_MS = 600_000

export function sseEventChunk(event: WireEvent): SseChunk {
  return `id: ${event.cursor}\nevent: board\ndata: ${JSON.stringify(event)}\n\n`
}

/** A bare `id:`: the filters skipped this event, the cursor still advances. */
export function sseCursorChunk(cursor: WireId): SseChunk {
  return `id: ${cursor}\n\n`
}
