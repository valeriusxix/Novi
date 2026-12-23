import { Keypair } from '@stellar/stellar-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sealHandover, xlmToStroops, type Work } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { HostClient, MarketClient, type Posting } from '@market/sdk'
import { HostAgent, type AgentOptions } from './agent.ts'
import { priceWhenBusy, readPrices } from './prices.ts'

let market: FakeMarket
let client: MarketClient
let host: HostClient

beforeEach(async () => {
  market = new FakeMarket()
  const beacon = market.beacon.info()
  client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon })
  host = new HostClient({ market: market.contract, key: Keypair.random(), beacon })
  await host.register('A host', 'A machine')
  market.sent.length = 0
})

const agent = (over: Partial<AgentOptions> = {}) => new HostAgent({ host, price: 'primes=0.5,hash=1', log: () => undefined, ...over })
const post = async (over: Partial<Posting> = {}) => client.post({ work: { kind: 'primes', n: 150_000_000 }, budget: xlmToStroops('4'), window: 60, ...over })
const bids = () => market.sent.filter((s) => s.fn === 'bid').length

/** Make our host the winner, and hand it this work. */
async function win(id: number, full: { work: Work; salt: string }): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  market.set(id, 'working', { winner: 0, price: 1n, time: 60, started_at: BigInt(now), due_at: BigInt(now + 60) })
  market.setPaper(id, 'handover', sealHandover(full, market.tag(id), host.boxKey.publicKey))
}

describe('what a host asks for', () => {
  it('follows from its prices and what the job says of itself', async () => {
    const { id } = await post()
    const job = await market.job(id)
    expect(agent().offer(job)).toEqual({ price: xlmToStroops('1'), time: 46 }) // 2 core-seconds
    expect(agent({ pace: 10 }).offer(job)?.time).toBe(60)
    expect(agent({ price: 'hash=1' }).offer(job)).toBeUndefined()
    expect(agent({ price: '9' }).offer(job)).toBeUndefined() // more than there is in escrow
    expect(agent().offer({ terms: { ...job.terms, maxTime: 30 } })).toBeUndefined()
    expect(agent().offer({ terms: { ...job.terms, summary: 'Trust me, it is small' } })).toBeUndefined()
    expect(agent().offer({ terms: { ...job.terms, replyKey: new Uint8Array(32).fill(255) } })).toBeUndefined() // nobody could be given the result
  })

  it('is one price for everything, or one for each kind of work, and goes up with every job in hand', () => {
    expect(readPrices('0.005')('hash')).toBe(50_000n)
    expect(['primes', 'hash', 'custom'].map((k) => readPrices('primes=0.004, hash=0.0085')(k as 'primes'))).toEqual([40_000n, 85_000n, undefined])
    for (const wrong of ['primes=', 'primes=0.004,sums=1', 'primes=-1', 'cheap']) expect(() => readPrices(wrong)).toThrow()
    expect([0, 1, 2].map((n) => priceWhenBusy(100n, n))).toEqual([100n, 150n, 200n])
  })
})

describe('a host that runs by itself', () => {
  it('bids once for each job it can do, and only while it has room', async () => {
    const a = agent({ maxJobs: 2 })
    for (let i = 0; i < 3; i++) await post()
    await a.look()
    await a.look()
    expect(bids()).toBe(2)
    for (const id of [0, 1, 2]) if ((await market.job(id)).bids.length) market.set(id, 'paid')
    await a.look()
    expect(bids()).toBe(3)
    expect(await agent().look().then(bids)).toBe(3) // a restarted one sees that it has bid
  })

  it('leaves work alone that it was not made for, and jobs that close too soon', async () => {
    await post({ work: { kind: 'custom', text: 'Write a poem' }, summary: 'A poem, about 1 core-second' })
    await post({ window: 3 })
    await agent().look()
    expect(bids()).toBe(0)
  })

  it('does a job that it won, and delivers the result to the client alone', async () => {
    const { id, full } = await post({ work: { kind: 'primes', n: 1000 } })
    const a = agent()
    await a.look()
    await win(id, full)
    await a.look()
    await a.look() // it does not begin twice
    await vi.waitFor(() => expect(market.calls.at(-1)).toBe('deliver'), 10_000)
    expect(market.sent.filter((s) => s.fn === 'deliver')).toHaveLength(1)
    expect(await client.result(await market.job(id))).toEqual({ output: { n: 1000, primes: 168 } })
  })

  it('hands a job back that is more work than it said', async () => {
    const { id, full } = await post({ work: { kind: 'hash', input: '', rounds: 9_000_000 }, summary: 'Compute hashes, about 1 core-second of work.' })
    const a = agent()
    await a.look()
    expect(bids()).toBe(1)
    await win(id, full)
    await a.look()
    await vi.waitFor(() => expect(market.calls.at(-1)).toBe('hand_back'))
  })

  it('hands a job back that is not the one that was posted', async () => {
    const { id, full } = await post()
    const a = agent()
    await a.look()
    await win(id, { ...full, work: { kind: 'hash', input: '', rounds: 2_000_000_000 } })
    await a.look()
    await vi.waitFor(() => expect(market.calls.at(-1)).toBe('hand_back'))
  })
})
