import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { auctionTag, LocalBeacon, openBid, roundAt, sealKeyFrom, type Auction, type MarketConfig, type MarketHost, type SealedBid } from '../../../packages/core/src/index.ts'
import { Bidder, type BidderMarket, type BidderOptions } from './bidder.ts'

/** What a host does with an auction: from the hint to the sealed price, and from the award to the job. */

const relay = sealKeyFrom(new Uint8Array(32).fill(1))
const beacon = new LocalBeacon(Math.floor(Date.now() / 1000) - 100, 1)
const JOB = 'ab'.repeat(32)
const ME = 3

function setup(opts: Partial<BidderOptions> = {}) {
  const auctions: Auction[] = []
  const sent: string[] = []
  const bids: SealedBid[] = []
  const market: BidderMarket = {
    id: StrKey.encodeContract(Buffer.alloc(32, 9)),
    config: async () => ({ sealKey: relay.publicKey }) as MarketConfig,
    hostByKey: async () => ({ id: ME }) as MarketHost,
    auctionCount: async () => auctions.length,
    auction: async (id) => {
      if (!auctions[id]) throw new Error('no such auction')
      return { ...auctions[id] }
    },
    bid: async (_key, id, hostId, bid) => {
      sent.push(`bid ${id} as ${hostId}`)
      bids.push(bid)
      return { hash: 'tx' }
    },
    accept: async (_key, id) => {
      sent.push(`accept ${id}`)
      auctions[id].state = 'accepted'
      return { hash: 'tx' }
    },
  }
  const bidder = new Bidder({ key: Keypair.random(), market, beacon: beacon.info(), price: () => 42n, log: () => undefined, ...opts })
  /** An auction whose bidding ends in 5 seconds, and whose prices can be opened right after that unless `opensIn` says otherwise. */
  const open = (over: Partial<Auction> = {}, opensIn = 5) => {
    const now = Math.floor(Date.now() / 1000)
    const id = auctions.length
    auctions.push({ id, state: 'open', kind: 'primes', job: JOB, maxPrice: 100n, maxSeconds: 60, openedAt: now, closesAt: now + 5, round: roundAt(beacon, now + opensIn), bids: [], seconds: 0, ...over })
    return id
  }
  const award = (id: number, winner = ME) => Object.assign(auctions[id], { state: 'awarded', winner, price: 50n, acceptBy: Math.floor(Date.now() / 1000) + 120 })
  return { bidder, auctions, sent, bids, open, award, market }
}
/** Time stands still in these tests until it is moved on. */
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const start = (opts?: Partial<BidderOptions>) => {
  vi.useFakeTimers()
  return setup(opts)
}
afterEach(() => void vi.useRealTimers())

describe('bidding', () => {
  it('sends a price that only the relay can open, and only after bidding ends', async () => {
    const { bidder, open, sent, bids, auctions, market } = start()
    const id = open()
    bidder.hint(id)
    bidder.hint(id) // told twice
    await wait(10)
    expect(sent).toEqual(['bid 0 as 3'])
    const { round } = auctions[id]
    expect(beacon.signature(round)).toBeUndefined()
    await wait(6000)
    const context = { tag: auctionTag(market.id, id), hostId: ME, round }
    expect(openBid(bids[0], context, relay, beacon.signature(round)!)).toMatchObject({ opened: { price: 42n } })
    expect(openBid(bids[0], context, sealKeyFrom(new Uint8Array(32).fill(2)), beacon.signature(round)!)).not.toHaveProperty('opened')
  })

  it('stays out when it has no price, when the maximum is lower, and when there is no time left', async () => {
    let price: bigint | undefined
    const { bidder, open, sent } = start({ price: () => price })
    bidder.hint(open())
    await wait(10)
    price = 101n
    bidder.hint(open())
    await wait(10)
    price = 100n
    bidder.hint(open({ closesAt: Math.floor(Date.now() / 1000) + 3 }))
    bidder.hint(open({ state: 'no-winner' }))
    await wait(10)
    expect(sent).toEqual([])
    bidder.hint(open())
    await wait(10)
    expect(sent).toEqual(['bid 4 as 3'])
  })

  it('refuses an auction whose prices could be read while bidding is on', async () => {
    const log: string[] = []
    const { bidder, open, sent } = start({ log: (m) => log.push(m) })
    bidder.hint(open({}, 1))
    await wait(10)
    expect(sent).toEqual([])
    expect(log.join()).toMatch(/would be open before bidding ends/)
  })

  it('finds auctions by itself, without a word from the relay', async () => {
    const { bidder, open, sent } = start()
    open() // from before this host started
    const stop = bidder.watch(1000)
    await wait(10)
    const id = open({ closesAt: Math.floor(Date.now() / 1000) + 9 }, 9)
    await wait(1100)
    expect(sent).toEqual([`bid ${id} as 3`])
    stop()
  })
})

describe('winning', () => {
  it('confirms on chain, keeps room for the job, and takes that job only, once', async () => {
    const { bidder, open, award, sent } = start()
    const id = open()
    bidder.hint(id)
    await wait(10)
    expect(bidder.expecting).toBe(1)
    await wait(6000)
    award(id)
    await wait(2000)
    expect(sent).toEqual(['bid 0 as 3', 'accept 0'])
    expect(bidder.expecting).toBe(1)
    await expect(bidder.claim(id, 'cd'.repeat(32))).rejects.toMatchObject({ status: 400 })
    await bidder.claim(id, JOB)
    expect(bidder.expecting).toBe(0)
    await expect(bidder.claim(id, JOB)).rejects.toMatchObject({ status: 409 })
  })

  it('takes a job that comes before it has seen that it won, and still confirms', async () => {
    const { bidder, open, award, sent } = start()
    const id = open()
    bidder.hint(id)
    await wait(6000)
    award(id)
    await bidder.claim(id, JOB)
    expect(bidder.expecting).toBe(0)
    await wait(2000)
    expect(sent).toContain('accept 0')
    expect(bidder.expecting).toBe(0)
  })

  it('takes no job from an auction that another host won, or that is over', async () => {
    const { bidder, open, award, auctions, sent } = start()
    const [lost, over] = [open(), open()]
    bidder.hint(lost)
    await wait(6000)
    award(lost, 1)
    award(over)
    auctions[over].state = 'paid'
    await wait(2000)
    for (const id of [lost, over]) await expect(bidder.claim(id, JOB)).rejects.toMatchObject({ status: 403 })
    expect(sent).toEqual(['bid 0 as 3'])
    expect(bidder.expecting).toBe(0)
  })

  it('gives up its place when the renter never comes', async () => {
    const { bidder, open, award } = start()
    const id = open()
    bidder.hint(id)
    await wait(6000)
    award(id)
    await wait(2000)
    expect(bidder.expecting).toBe(1)
    await wait(125_000)
    expect(bidder.expecting).toBe(0)
  })
})

describe('being paid', () => {
  const MINUTE = 60_000

  it('goes on bidding for a relay that pays for every second', async () => {
    const { bidder, open, award, auctions, sent } = start()
    const id = open()
    award(id)
    void bidder.ranFor(id, 4)
    await wait(MINUTE)
    Object.assign(auctions[id], { state: 'paid', seconds: 4 })
    await wait(15 * MINUTE)
    bidder.hint(open())
    await wait(10)
    expect(sent).toEqual(['bid 1 as 3'])
  })

  it('stops for one that is late, until it has paid', async () => {
    const { bidder, open, award, auctions, sent } = start()
    const id = open()
    award(id)
    void bidder.ranFor(id, 4)
    await wait(11 * MINUTE)
    bidder.hint(open())
    await wait(10)
    expect(sent).toEqual([])
    Object.assign(auctions[id], { state: 'paid', seconds: 4 })
    await wait(MINUTE)
    bidder.hint(open())
    await wait(10)
    expect(sent).toEqual(['bid 2 as 3'])
  })

  it('stops for good for one that pays for fewer seconds than ran, or says there was nothing to pay', async () => {
    for (const end of [{ state: 'paid', seconds: 3 }, { state: 'unpaid', seconds: 0 }] as const) {
      const { bidder, open, award, auctions, sent } = start()
      const id = open()
      Object.assign(award(id), end)
      void bidder.ranFor(id, 4)
      await wait(MINUTE)
      auctions[id].seconds = 4 // too late: it can be paid only once
      await wait(MINUTE)
      bidder.hint(open())
      await wait(10)
      expect(sent).toEqual([])
      vi.useRealTimers()
    }
  })
})
