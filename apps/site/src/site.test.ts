import { Keypair } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { signReceipt, type Auction, type Receipt } from '../../../packages/core/src/index.ts'
import { fromText, toText } from './receipts.ts'
import { shownFrom } from './Round.tsx'
import { ago, standing } from './words.ts'

const auction = (part: Partial<Auction>): Auction => ({
  id: 3, state: 'open', kind: 'primes', job: '00'.repeat(32), maxPrice: 100_000n, maxSeconds: 60, openedAt: 1000, closesAt: 1020, round: 5n, seconds: 0,
  bids: [0, 1, 2].map((hostId) => ({ hostId, commitment: new Uint8Array(32), unreadable: false })), ...part,
})

describe('what the site says about an auction', () => {
  it('follows it from the first bid to the last second', () => {
    expect(standing(auction({}), 1005)).toBe('Bidding, 15 s left')
    expect(standing(auction({}), 1030)).toBe('Opening the prices')
    expect(standing(auction({}), 9999)).toBe('Left open')
    expect(standing(auction({ state: 'paid', winner: 1, price: 50_000n, seconds: 1 }))).toBe('Paid for 1 second')
    expect(standing(auction({ state: 'no-winner', bids: [] }))).toBe('Nobody bid')
    expect(standing(auction({ state: 'forfeited', winner: 1 }))).toBe('Winner did not show up')
  })

  it('lights nobody before there is a winner', () => {
    const bidding = shownFrom(auction({}), 1005)
    expect(bidding.winner).toBeUndefined()
    expect(bidding.left).toEqual({ seconds: 15, of: 20 })
    expect(shownFrom(auction({}), 1025)).toMatchObject({ winner: undefined, left: undefined, middle: { big: 'Closed' } })
    expect(shownFrom(auction({ state: 'awarded', winner: 2, price: 1n }), 1025)).toMatchObject({ winner: 2, middle: undefined })
  })

  it('tells how long ago in one unit', () => {
    expect([ago(1000, 1030), ago(1000, 1000 + 7200), ago(1000, 1000 + 3 * 86_400)]).toEqual(['just now', '2 h ago', '3 days ago'])
  })
})

describe('receipt files', () => {
  const relay = Keypair.random()
  const receipt = (channel: string, job: string): Receipt => ({
    v: 1, channel, job, auction: 1, hostId: 0, seconds: 2, pricePerSec: '50000', amount: '100000', cumulative: '100000', startedAt: 1, endedAt: 3,
    jobHash: 'ab'.repeat(32), resultHash: 'cd'.repeat(32), outcome: 'done',
  })
  const [a, b] = ['CDF2CWDIWYSY7XWTWZGENGCBHZXWGNWCLYPFBZW7WJ3GC4R4WX4ZWFRU', 'CB2LYIWPVNEZ2PDU2A6ZVJRNEET4QZYYRWNSJTNXYGPU54E2DAY3ESJT']

  it('come back as they were saved', () => {
    const file = { channel: a, receipts: [signReceipt(relay, receipt(a, 'job-1'))] }
    expect(fromText(toText(file))).toEqual(file)
    expect(fromText(JSON.stringify(file.receipts))).toEqual(file)
  })

  it('are refused when they cannot be one channel’s receipts', () => {
    expect(() => fromText('hello')).toThrow('not JSON')
    expect(() => fromText('{"receipts":[]}')).toThrow('no receipts')
    expect(() => fromText(JSON.stringify([a, b].map((c, i) => signReceipt(relay, receipt(c, `job-${i}`)))))).toThrow('more than one channel')
  })
})
