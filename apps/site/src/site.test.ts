import { Networks } from '@stellar/stellar-sdk'
import { describe, expect, it, vi } from 'vitest'
import { BEACON, TESTNET, type Job } from '@market/core'
import vercel from '../../../vercel.json' with { type: 'json' }
import { shownFrom } from './Round.tsx'
import { ago, countdown, kindName, span, standing } from './words.ts'

const job = (part: Partial<Job>): Job => ({
  id: 3, state: 'open', client: 'G', openedAt: 1000, round: 5n, deposit: 10n, escrow: 100n,
  terms: { kind: 'primes', summary: '', details: new Uint8Array(32), replyKey: new Uint8Array(32), lock: 100n, budget: new Uint8Array(32), weights: { price: 50, rating: 30, time: 20 }, closesAt: 1100, maxTime: 600, reviewTime: 600, fallback: true, minRating: 0 },
  judge: 'G', judgeKey: new Uint8Array(32),
  bids: [0, 1, 2].map((hostId) => ({ hostId, rating: 500, commitment: new Uint8Array(32), standby: true, unreadable: false, tried: false, claims: false })), ...part,
})
const winner = { slot: 2, hostId: 2, price: 5n, time: 60 }

describe('what the site says about a job', () => {
  it('follows it from the first bid to the end', () => {
    expect(standing(job({}), 1040)).toBe('Bidding, 60 seconds left')
    expect(standing(job({}), 1100)).toBe('Opening the bids')
    expect(standing(job({ bids: [] }), 1100)).toBe('Bidding is over')
    expect(standing(job({ state: 'paid', winner }))).toBe('Approved and paid')
    expect(standing(job({ state: 'cancelled', bids: [] }))).toBe('Nobody bid')
  })

  it('is always in words, whatever a stranger writes for the kind of a job', () => {
    expect([kindName('primes'), kindName('other')]).toEqual(['Prime count', 'other'])
    // Anything but a text stops the page.
    for (const kind of ['__proto__', 'constructor', 'toString', 'valueOf']) expect(kindName(kind)).toBe(kind)
  })

  it('lights nobody before there is a winner, and then more and more', () => {
    expect(shownFrom(job({}), 1040)).toMatchObject({ left: { seconds: 60, of: 100 }, middle: { big: '1:00' } })
    expect(shownFrom(job({}), 1101)).toMatchObject({ middle: { big: 'Closed' } })
    expect(shownFrom(job({}), 1040).winner).toBeUndefined()
    const lit = (['working', 'delivered', 'paid'] as const).map((state) => shownFrom(job({ state, winner }), 1200).lit!)
    expect(lit).toEqual([...lit].sort())
    expect(lit.at(-1)).toBe(1)
  })

  it('shows who let the job down when the next one takes over', () => {
    const bids = job({}).bids.map((b, i) => ({ ...b, tried: i === 0 }))
    expect(shownFrom(job({ state: 'rematch', bids }), 1200)).toMatchObject({ bids: [{ out: 'let the job down' }, {}, {}], middle: { big: 'Next' } })
  })

  it('counts time the way people do', () => {
    expect([span(1), span(90), span(900), span(7200), span(3 * 86_400)]).toEqual(['1 second', '90 seconds', '15 minutes', '2 hours', '3 days'])
    expect([countdown(9.2), countdown(61), countdown(3 * 3600 + 120)]).toEqual(['10', '1:01', '3 h 2 min'])
    expect([ago(1000, 1030), ago(1000, 1000 + 7200), ago(1000, 1000 + 3 * 86_400)]).toEqual(['just now', '2 h ago', '3 days ago'])
  })
})

describe('the accounts that the site makes', () => {
  it('are for play money, so there are none on the main network', async () => {
    const kept: Record<string, string> = {}
    vi.stubGlobal('localStorage', { getItem: (k: string) => kept[k] ?? null, setItem: (k: string, v: string) => void (kept[k] = v) })
    vi.doMock('@market/core', async (load) => {
      const core = await load<typeof import('@market/core')>()
      return { ...core, TESTNET: { ...core.TESTNET, passphrase: Networks.PUBLIC }, friendbot: async () => undefined }
    })
    const { me } = await import('./account.ts')
    await expect(me.client()).rejects.toThrow('play money only')
    expect(kept).toEqual({})
  })
})

it('may call the servers that it needs, and no others', () => {
  const policy = vercel.headers[0].headers.find((h) => h.key === 'Content-Security-Policy')!.value
  const allowed = /connect-src 'self' ([^;]*)/.exec(policy)![1].split(' ')
  const needed = [TESTNET.rpcUrl, TESTNET.friendbotUrl, ...BEACON.urls].map((url) => new URL(url).origin)
  expect(allowed).toEqual(expect.arrayContaining(needed))
  expect(allowed.every((url) => url.startsWith('https://'))).toBe(true)
})
