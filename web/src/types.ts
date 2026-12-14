import type { WireActor, WireMessage } from '../../src/protocol/wire'

/** `by` as the protocol sends it on every message. */
export interface By {
  actor: string
  principal: string
  profile: string | null
}

/** Wire fields the SPA never reads; pending posts leave them out. */
type Unread = 'origin' | 'from' | 'undelivered' | 'links'

/**
 * A message as the SPA reads it. `by` and `thread` are optional so a pending post can render
 * before the server names them; `author.id` is optional because the wire drops it.
 */
export type Msg = Omit<WireMessage, 'author' | 'by' | 'thread' | Unread> &
  Partial<Pick<WireMessage, Unread>> & {
    author: Omit<WireActor, 'id'> & { id?: string }
    by?: By
    thread?: string
  }

export interface Me {
  actor: string
  principal: string
  kind: WireActor['kind']
  handle: string
  name: string
  avatar: string | null
  profile: string | null
  can?: Record<string, string[]>
}

export interface ChannelInfo {
  path: string
  lastIndex?: number
  messages?: number
  threads?: number
}

export type Actor = WireActor
