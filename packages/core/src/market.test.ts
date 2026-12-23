import { Keypair, type rpc } from '@stellar/stellar-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configScVal, JobWatch, KeyCaller, MarketContract, type MarketConfig } from './index.ts'
import { FakeMarket } from './testing.ts'

describe('how the market is set up', () => {
  let config: MarketConfig
  let reads: number
  let market: MarketContract

  beforeEach(async () => {
    vi.useFakeTimers()
    const fake = new FakeMarket()
    config = await fake.config()
    reads = 0
    const simulateTransaction = async () => {
      reads++
      return { id: '1', latestLedger: 1, events: [], _parsed: true, transactionData: {}, result: { auth: [], retval: configScVal(config) } }
    }
    market = new MarketContract({ simulateTransaction } as unknown as rpc.Server, fake.id)
  })
  afterEach(() => vi.useRealTimers())

  it('is read again after a while, so that nobody goes on sealing for a key that was replaced', async () => {
    const before = config.sealKey
    expect((await market.config()).sealKey).toEqual(before)
    config = { ...config, sealKey: new Uint8Array(32).fill(1) }
    await market.config()
    expect(reads).toBe(1)
    expect((await market.config(true)).sealKey).toEqual(config.sealKey) // or at once, where it matters
    config = { ...config, sealKey: before }
    vi.advanceTimersByTime(61_000)
    expect((await market.config()).sealKey).toEqual(before)
  })

  it('has to be in XLM, as all amounts here are', async () => {
    config = { ...config, token: new FakeMarket().id }
    await expect(market.config()).rejects.toThrow('not paid in XLM')
  })
})

describe('watching the jobs of a market', () => {
  const nobody = new KeyCaller(Keypair.random())
  let market: FakeMarket
  const post = async () => {
    const id = await market.jobCount()
    const terms = { lock: 100n, closes_at: 0n, max_time: 1, review_time: 1, weights: { price: 100, rating: 0, time: 0 }, kind: 'primes', summary: '', details: new Uint8Array(new Uint32Array(8).fill(id + 1).buffer), reply_key: new Uint8Array(32), budget: new Uint8Array(32), fallback: true, min_rating: 0 }
    ;(market as unknown as { keep: (fn: string, args: unknown[]) => void }).keep('post', [nobody.address, terms, new Uint8Array(1), new Uint8Array(1)])
    return id
  }
  beforeEach(() => void (market = new FakeMarket()))
  const ids = (watch: JobWatch) => [...watch.jobs.keys()].sort((a, b) => a - b)

  it('finds every one that goes on, however many came after it, and forgets those that are over', async () => {
    for (let i = 0; i < 65; i++) await post()
    for (let i = 0; i < 65; i++) if (i % 30 !== 3) market.set(i, 'paid')
    const watch = new JobWatch(market.contract)
    await watch.look()
    expect(ids(watch)).toEqual([3, 33, 63])
    market.set(33, 'missed')
    await watch.look()
    expect(ids(watch)).toEqual([3, 33, 63]) // an old one is looked at now and then
    await watch.look({ close: (j) => j.id === 33 }) // or each time
    expect(ids(watch)).toEqual([3, 63])
  })

  it('goes on with one that is over, for as long as it is told to', async () => {
    let wanted = true
    for (let i = 0; i < 30; i++) await post()
    const watch = new JobWatch(market.contract, -1, (job) => wanted && job.id === 2)
    for (let i = 0; i < 30; i++) market.set(i, 'missed')
    await watch.look()
    await watch.look()
    expect(ids(watch)).toEqual([2])
    wanted = false
    await watch.look()
    expect(ids(watch)).toEqual([])
  })

  it('misses none that came in one rush, and is not held up by one that cannot be read', async () => {
    const watch = new JobWatch(market.contract, -1)
    const first = await post()
    await watch.look()
    for (let i = 0; i < 50; i++) await post()
    await watch.look()
    expect(watch.jobs.size).toBe(51)
    const real = market.job.bind(market)
    market.job = async (id) => (id === first ? Promise.reject(new Error('no answer')) : real(id))
    market.set(1, 'paid')
    await watch.look()
    expect(watch.jobs.has(first)).toBe(true)
    expect(watch.jobs.has(1)).toBe(false)
  })
})
