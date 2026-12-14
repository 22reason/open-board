import { describe, expect, it } from 'vitest'
import { client, person, socket, unique } from './helpers'

type Frame = {
  t: string
  cursor?: string
  event?: { cursor: string; message?: { id: string } }
  post?: string
}
const parse = (frames: string[]) => frames.map((f) => JSON.parse(f) as Frame)
const events = (frames: string[]) => parse(frames).filter((f) => f.t === 'event')

describe('the live socket', () => {
  it('sends start, then matching events as they commit, with the caller post echo key', async () => {
    const { token } = await person()
    const c = client(token)
    const channel = unique('live')
    const live = await socket(token, `mode=app&channel=${channel}`)
    await live.until((f) => f.length >= 1)
    const [start] = parse(live.frames)
    if (!start) throw new Error('no start frame')
    expect(start.t).toBe('start')
    await c.post('/messages', { channel: unique('elsewhere'), text: 'not this' })
    const id = unique('client')
    const { message } = await c.post('/messages', { channel, text: 'this', id })
    await live.until((f) => events(f).length >= 1)
    const [frame] = events(live.frames)
    if (!frame) throw new Error('no event frame')
    expect(frame.event?.message?.id).toBe(message.id)
    expect(frame.post).toBe(id)
    expect(Number(frame.event?.cursor)).toBeGreaterThan(Number(start.cursor))
    live.ws.close(1000)
  })

  it('catches up on more than 200 events in pages, without gaps or repeats, then goes live', async () => {
    const { token } = await person()
    const c = client(token)
    const channel = unique('catchup')
    const start = (await c.get(`/events?channel=${channel}&last=1`)).cursor
    const posted: string[] = []
    for (let n = 0; n < 450; n++)
      posted.push((await c.post('/messages', { channel, text: `m${n}` })).message.id)
    const live = await socket(token, `mode=app&channel=${channel}&after=${start}`)
    // A post while the socket catches up lands once, in order.
    const during = c.post('/messages', { channel, text: 'during' })
    await live.until((f) => events(f).length >= 451, 15000)
    posted.push((await during).message.id)
    const after = (await c.post('/messages', { channel, text: 'after' })).message.id
    posted.push(after)
    await live.until((f) => events(f).length >= 452, 5000)
    const ids = events(live.frames).map((f) => f.event?.message?.id)
    expect(ids).toEqual(posted)
    const cursors = events(live.frames).map((f) => Number(f.event?.cursor))
    expect(cursors).toEqual([...cursors].sort((a, b) => a - b))
    expect(new Set(cursors).size).toBe(cursors.length)
    live.ws.close(1000)
  })

  it('sends C with the cursor when nothing matches, then R on the first match', async () => {
    const { token } = await person()
    const c = client(token)
    const channel = unique('pollsock')
    const live = await socket(token, `mode=poll&channel=${channel}`)
    await live.until((f) => f.length >= 1)
    expect(live.frames[0]).toMatch(/^C\d+$/)
    await c.post('/messages', { channel: unique('other'), text: 'no' })
    await live.until((f) => f.length >= 2)
    const [first, second] = live.frames.map((x) => Number(x.slice(1)))
    expect(second).toBeGreaterThan(first ?? Infinity)
    const { message } = await c.post('/messages', { channel, text: 'yes' })
    await live.until((f) => f.some((x) => x.startsWith('R')))
    const body = JSON.parse(live.frames.find((x) => x.startsWith('R'))!.slice(1))
    expect(body.events.map((e: { message: { id: string } }) => e.message.id)).toEqual([message.id])
  })

  it('matches by= on a profile that first posts after the socket opened', async () => {
    const ada = await person()
    const channel = unique('byprof')
    await client(ada.token).post('/messages', { channel, text: 'ada is an actor now' })
    const live = await socket(ada.token, `mode=app&by=${ada.principal.handle}`)
    await live.until((f) => f.length >= 1)
    const agent = client(ada.token, undefined, { 'x-board-profile': unique('agent') })
    const { message } = await agent.post('/messages', { channel, text: 'first post as a profile' })
    expect(
      (await client(ada.token).get(`/events?by=${ada.principal.handle}&last=1`)).events[0].message.id,
    ).toBe(message.id)
    await live.until((f) => events(f).length >= 1)
    expect(events(live.frames)[0]?.event?.message?.id).toBe(message.id)
    live.ws.close(1000)
  })

  it('needs an upgrade and a mode', async () => {
    const c = client((await person()).token)
    expect((await c.call('GET', '/_ob/live?mode=app')).status).toBe(426)
  })

  it('closes when the token behind it is revoked', async () => {
    const { token, tokenId } = await person()
    const live = await socket(token, 'mode=app')
    await live.until((f) => f.length >= 1)
    const { admin } = await import('./helpers')
    expect((await admin(`/tokens/${tokenId}/revoke`, {})).status).toBe(200)
    await live.until((f) => f.some((x) => x.includes('"revoked"')) || live.ws.readyState === WebSocket.CLOSED)
  })
})
