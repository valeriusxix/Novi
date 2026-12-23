import { Keypair } from '@stellar/stellar-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openOffer, sealHandover, xlmToStroops, type Work } from '@market/core'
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
    const but = (terms: Partial<typeof job.terms>) => ({ ...job, terms: { ...job.terms, ...terms } })
    expect(agent().offer(but({ maxTime: 30 }))).toBeUndefined()
    expect(agent().offer(but({ summary: 'Trust me, it is small' }))).toBeUndefined()
    expect(agent().offer(but({ replyKey: new Uint8Array(32).fill(255) }))).toBeUndefined() // nobody could be given the result
  })

  it('is nothing if the client wants too much of a deposit for it', async () => {
    const { id } = await post({ lock: xlmToStroops('1000') }) // a deposit of 100 XLM for a job of 1
    const job = await market.job(id)
    expect(agent().offer(job)).toBeUndefined()
    expect(agent({ maxDeposit: xlmToStroops('100') }).offer(job)).toBeUndefined() // still a hundred times what it earns
    expect(agent({ maxDepositRatio: 100 }).offer(job)).toBeUndefined()
    expect(agent({ maxDeposit: xlmToStroops('100'), maxDepositRatio: 100 }).offer(job)).toBeDefined()
    const { id: fair } = await post({ lock: xlmToStroops('10') })
    expect(agent().offer(await market.job(fair))).toBeDefined()
    expect(agent({ maxDepositRatio: 1, price: '0.4' }).offer(await market.job(fair))).toBeUndefined() // 1 XLM for 0.8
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

  it('finds a job that it won before a restart, however many came after it', async () => {
    const { id, full } = await post({ work: { kind: 'primes', n: 1000 } })
    await agent().look()
    await win(id, full)
    for (let i = 0; i < 25; i++) market.set((await post()).id, 'paid')
    await agent().look() // a new one, that remembers nothing
    await vi.waitFor(() => expect(market.calls.at(-1)).toBe('deliver'), 10_000)
    expect(market.sent.at(-1)!.args[0]).toBe(id)
  })

  it('looks into it when the operator leaves its bid out, and leaves a market whose operator lies', async () => {
    const beacon = market.beacon.info(['http://beacon.test'])
    vi.stubGlobal('fetch', async (url: string) => new Response(JSON.stringify({ signature: market.beacon.signature(BigInt(url.split('/').at(-1)!), Date.now() + 9e6) })))
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      host = new HostClient({ market: market.contract, key: host.key, beacon })
      const log: string[] = []
      const a = agent({ maxJobs: 9, log: (m) => log.push(m) })
      /** The operator leaves our bid out of a new job, with the evidence that it can make for this box. */
      const leftOut = async (broken: boolean) => {
        const { id } = await post()
        await a.look()
        const job = await market.job(id)
        const about = { tag: market.tag(id), who: 0, round: job.round }
        const box = (await market.sealed(id, 0))!.slice()
        // Evidence for another box is what a lying operator has: ours opens.
        if (broken) box[100] ^= 1
        const wrong = { commitment: job.bids[0].commitment, box }
        const said = openOffer(wrong, about, market.operatorSeal, market.beacon.signature(job.round, Date.now() + 9e6)!)
        if (broken) market.setBox(id, 0, box)
        vi.setSystemTime(Date.now() + 120_000) // the beacon's round is out
        market.leaveOut(id, 0, 'evidence' in said ? said.evidence : { shared: new Uint8Array(32), proof: new Uint8Array(64) })
        market.set(id, 'no-winner') // and with that the job is over
        await a.look()
        await vi.waitFor(() => expect(log.some((l) => l.includes(`bid for job ${id} out`) || l.includes(`bid for job ${id} although`))).toBe(true), 5000)
      }
      await leftOut(true)
      expect(log.at(-1)).toContain('and it does not open')
      const before = bids()
      await leftOut(false)
      expect(log.at(-1)).toContain('WARNING')
      expect(bids()).toBe(before + 1)
      await post()
      await a.look()
      expect(bids()).toBe(before + 1)

      log.length = 0
      await agent({ log: (m) => log.push(m) }).look() // one that was started again finds out too
      await vi.waitFor(() => expect(log.some((l) => l.includes('WARNING'))).toBe(true), 5000)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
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
    // It costs half the deposit now, so it asks the judge for that.
    expect(await market.claim(id, 0)).toBeDefined()
  })
})
