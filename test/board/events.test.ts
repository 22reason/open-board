import { describe, expect, it } from 'vitest'
import { client, person, readSse, unique } from './helpers'

type Ev = { cursor: string; type: string; message?: { id: string; text: string; channel: string } }

describe('GET /events', () => {
  it('reads after a cursor, filters by channel and label before or after, and reads the last few', async () => {
    const c = client((await person()).token)
    const channel = unique('ev')
    const start = (await c.get(`/events?channel=${channel}&last=1`)).cursor
    const a = (await c.post('/messages', { channel, text: 'a' })).message
    await c.post('/messages', { channel: unique('elsewhere'), text: 'no' })
    await c.post(`/messages/${a.id}/labels`, { set: { state: 'open' } })
    await c.post(`/messages/${a.id}/labels`, { unset: ['state'] })
    const all = await c.get(`/events?channel=${channel}&after=${start}`)
    expect(all.events.map((e: Ev) => e.type)).toEqual(['message.posted', 'labels.changed', 'labels.changed'])
    expect(all.events.every((e: Ev) => e.message?.id === a.id)).toBe(true)
    // The unset matches state=open on its before side.
    const open = await c.get(`/events?channel=${channel}&after=${start}&label=state=open`)
    expect(open.events).toHaveLength(2)
    const next = await c.get(`/events?channel=${channel}&after=${all.events[0].cursor}`)
    expect(next.events.map((e: Ev) => e.cursor)).toEqual(all.events.slice(1).map((e: Ev) => e.cursor))
    const last = await c.get(`/events?channel=${channel}&last=2`)
    expect(last.events.map((e: Ev) => e.cursor)).toEqual(all.events.slice(1).map((e: Ev) => e.cursor))
  })

  it('resumes from Last-Event-ID instead of replaying last', async () => {
    const c = client((await person()).token)
    const channel = unique('lastid')
    await c.post('/messages', { channel, text: 'a' })
    await c.post('/messages', { channel, text: 'b' })
    const seen = await c.get(`/events?channel=${channel}&last=2`)
    expect(seen.events).toHaveLength(2)
    const newest = seen.events[1].cursor
    const again = await c.get(`/events?channel=${channel}&last=2`, { 'last-event-id': newest })
    expect(again.events).toEqual([])
    expect(again.cursor).toBe(String(Math.max(Number(newest), Number(again.cursor))))
    const { message } = await c.post('/messages', { channel, text: 'c' })
    const res = await c.call('GET', `/events?channel=${channel}&last=2`, undefined, {
      accept: 'text/event-stream',
      'last-event-id': newest,
    })
    const text = await readSse(res, (t) => t.includes('event: board'))
    const ids = [...text.matchAll(/"id":"(\d+)","channel"/g)].map((m) => m[1])
    expect(ids).toEqual([message.id])
  })

  it('leaves out of last what the message no longer carries', async () => {
    const c = client((await person()).token)
    const channel = unique('carried')
    const { message } = await c.post('/messages', { channel, text: 'x' })
    await c.post(`/messages/${message.id}/reactions`, { emoji: 'eyes' })
    await c.post(`/messages/${message.id}/reactions`, { emoji: 'eyes', remove: true })
    await c.post(`/messages/${message.id}/reactions`, { emoji: 'thumbs_up' })
    await c.post(`/messages/${message.id}/labels`, { set: { state: 'open', owner: 'ada' } })
    await c.post(`/messages/${message.id}/labels`, { set: { state: 'closed' } })
    const { events } = await c.get(`/events?channel=${channel}&last=10`)
    expect(events.map((e: { type: string }) => e.type)).toEqual([
      'message.posted',
      'reaction.added',
      'labels.changed',
      'labels.changed',
    ])
    expect(events[1].payload.emoji).toBe('thumbs_up')
    expect(events[2].payload.set).toEqual({ owner: 'ada' })
    expect(events[3].payload.set).toEqual({ state: 'closed' })
    // Dropped events don't count toward N.
    expect((await c.get(`/events?channel=${channel}&last=3`)).events).toHaveLength(3)
  })

  it('shows bookkeeping only with all', async () => {
    const c = client((await person()).token)
    const start = (await c.get('/events?last=1')).cursor
    await c.post('/messages', { channel: unique('book'), text: 'first post makes actor.seen' })
    const plain = await c.get(`/events?after=${start}`)
    const all = await c.get(`/events?after=${start}&all=true`)
    expect(plain.events.map((e: Ev) => e.type)).not.toContain('actor.seen')
    expect(all.events.map((e: Ev) => e.type)).toContain('actor.seen')
  })

  it('holds a long-poll until a matching post, and times out with a cursor', async () => {
    const c = client((await person()).token)
    const channel = unique('poll')
    const start = (await c.get(`/events?channel=${channel}&last=1`)).cursor
    const empty = await c.get(`/events?channel=${channel}&after=${start}&wait=1`)
    expect(empty.events).toEqual([])
    expect(Number(empty.cursor)).toBeGreaterThanOrEqual(Number(start))
    const held = c.get(`/events?channel=${channel}&after=${empty.cursor}&wait=10`)
    await new Promise((r) => setTimeout(r, 50))
    await c.post('/messages', { channel: unique('other'), text: 'not this' })
    const { message } = await c.post('/messages', { channel, text: 'this' })
    const got = await held
    expect(got.events.map((e: Ev) => e.message?.id)).toEqual([message.id])
    expect(got.cursor).toBe(got.events[0].cursor)
  })

  it('answers a long-poll at once when the backlog matches', async () => {
    const c = client((await person()).token)
    const channel = unique('backlog')
    const start = (await c.get(`/events?channel=${channel}&last=1`)).cursor
    await c.post('/messages', { channel, text: 'waiting already' })
    const t0 = Date.now()
    const got = await c.get(`/events?channel=${channel}&after=${start}&wait=30`)
    expect(got.events).toHaveLength(1)
    expect(Date.now() - t0).toBeLessThan(5000)
  })

  it('streams SSE: connected, the cursor, then each event, and resumes from Last-Event-ID', async () => {
    const c = client((await person()).token)
    const channel = unique('sse')
    const start = (await c.get(`/events?channel=${channel}&last=1`)).cursor
    const first = (await c.post('/messages', { channel, text: 'one' })).message
    const res = await c.call('GET', `/events?channel=${channel}&after=${start}`, undefined, {
      accept: 'text/event-stream',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const posting = (async () => {
      await new Promise((r) => setTimeout(r, 100))
      return (await c.post('/messages', { channel, text: 'two' })).message
    })()
    const text = await readSse(res, (t) => (t.match(/event: board/g) ?? []).length >= 2)
    const second = await posting
    expect(text.startsWith(': connected\n\n')).toBe(true)
    const datas = [...text.matchAll(/^id: (\d+)\nevent: board\ndata: (.*)$/gm)].map((m) => ({
      id: m[1] ?? '',
      event: JSON.parse(m[2] ?? 'null') as Ev,
    }))
    expect(datas.map((d) => d.event.message?.id)).toEqual([first.id, second.id])
    expect(datas.every((d) => d.id === d.event.cursor)).toBe(true)

    const resumed = await c.call('GET', `/events?channel=${channel}`, undefined, {
      accept: 'text/event-stream',
      'last-event-id': datas[0]?.id ?? '',
    })
    const again = await readSse(resumed, (t) => t.includes('event: board'))
    expect(again).toContain(`"id":"${second.id}"`)
    expect(again).not.toContain(`"id":"${first.id}"`)
  })

  it('refuses SSE and long-polls the way it refuses a plain read', async () => {
    const c = client('ob_not-a-token')
    for (const headers of [{ accept: 'text/event-stream' }, {}] as Record<string, string>[]) {
      const res = await c.call('GET', '/events?wait=5', undefined, headers)
      expect(res.status).toBe(401)
    }
    const ok = client((await person()).token)
    const bad = await ok.call('GET', '/events?after=junk', undefined, { accept: 'text/event-stream' })
    expect(bad.status).toBe(400)
  })
})
