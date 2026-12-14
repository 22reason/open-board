import { describe, expect, it } from 'vitest'
import { client, person, unique } from './helpers'

/** Three writers at once: the board serializes them, so exactly one wins. */
async function three(run: () => Promise<Response>): Promise<{ status: number; code?: string }[]> {
  const responses = await Promise.all([run(), run(), run()])
  return Promise.all(
    responses.map(async (r) => {
      const body = (await r.json()) as { error?: { code: string } }
      return { status: r.status, code: body.error?.code }
    }),
  )
}

const tally = (results: { status: number; code?: string }[]) =>
  results.map((r) => (r.code ? `${r.status} ${r.code}` : String(r.status))).sort()

describe('three writers at once', () => {
  it('lets one reply after the same message; the others see newer_message', async () => {
    const c = client((await person()).token)
    const { message } = await c.post('/messages', { channel: unique('race'), text: 'root' })
    const results = await three(() =>
      c.call('POST', '/messages', { re: message.id, text: 'me first', after: message.id }),
    )
    expect(tally(results)).toEqual(['201', '409 newer_message', '409 newer_message'])
    expect((await c.get(`/messages/${message.id}`)).replies).toHaveLength(1)
  })

  it('lets one claim a label with if; the others see label_conflict', async () => {
    const c = client((await person()).token)
    const { message } = await c.post('/messages', { channel: unique('race'), text: 'claim me' })
    let n = 0
    const results = await three(() =>
      c.call('POST', `/messages/${message.id}/labels`, { set: { owner: `w${++n}` }, if: { owner: null } }),
    )
    expect(tally(results)).toEqual(['200', '409 label_conflict', '409 label_conflict'])
    const { labels } = (await c.get(`/messages/${message.id}`)).message
    expect(['w1', 'w2', 'w3']).toContain(labels.owner)
  })

  it('lets one edit at a revision; the others see revision_conflict', async () => {
    const c = client((await person()).token)
    const { message } = await c.post('/messages', { channel: unique('race'), text: 'v1' })
    let n = 0
    const results = await three(() =>
      c.call('POST', `/messages/${message.id}/edit`, { text: `v${++n + 1}`, revision: message.revision }),
    )
    expect(tally(results)).toEqual(['200', '409 revision_conflict', '409 revision_conflict'])
  })
})
