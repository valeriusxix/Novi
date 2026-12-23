import { Keypair } from '@stellar/stellar-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Beacon, KeyCaller } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { HostClient, MarketClient } from '@market/sdk'
import { inTurn, Keeper } from './keeper.ts'

let market: FakeMarket
let client: MarketClient
let host: HostClient
let keeper: Keeper
let log: string[]
const now = () => Math.floor(Date.now() / 1000)

/** Let time pass, with the keeper looking every two seconds. */
async function pass(seconds: number): Promise<void> {
  for (let i = 0; i < seconds; i += 2) {
    await vi.advanceTimersByTimeAsync(2000)
    await keeper.look()
    await vi.advanceTimersByTimeAsync(0)
  }
}

beforeEach(async () => {
  vi.useFakeTimers()
  market = new FakeMarket()
  log = []
  const info = market.beacon.info(['http://beacon.test'])
  const fetchRound = async (url: string | URL | Request) => {
    const signature = market.beacon.signature(BigInt(String(url).split('/').at(-1)!))
    return new Response(JSON.stringify({ signature }), { status: signature ? 200 : 404 })
  }
  client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: info })
  host = new HostClient({ market: market.contract, key: Keypair.random(), beacon: info })
  await host.register('A host', 'A machine')
  keeper = new Keeper({
    market: market.contract,
    caller: new KeyCaller(market.operator),
    sealKey: market.operatorSeal,
    beacon: new Beacon(info, fetchRound as typeof fetch),
    prover: { prove: async ({ slots }) => ({ winner: 0, ...('opened' in slots[0] ? slots[0].opened : { price: 0n, time: 0 }), proof: new Uint8Array(256) }) },
    log: (m) => log.push(m),
  })
  market.sent.length = 0
})
afterEach(() => vi.useRealTimers())

const post = async () => (await client.post({ work: { kind: 'primes', n: 100 }, budget: 100n, window: 30, maxTime: 60, reviewTime: 60 })).id

describe('the keeper', () => {
  it('gives the money back when nobody bids, and not a moment early', async () => {
    await post()
    await pass(30)
    expect(market.calls).toEqual(['post'])
    await pass(8)
    expect(market.calls).toEqual(['post', 'cancel'])
    expect(keeper.active).toBe(0)
  })

  it('awards a job once the beacon opens the bids, and only once', async () => {
    const id = await post()
    await host.bid(await market.job(id), { price: 50n, time: 20 })
    await pass(34)
    expect(market.calls).toEqual(['post', 'bid'])
    await pass(6)
    expect(market.calls).toEqual(['post', 'bid', 'award'])
    expect(market.sent[2]).toMatchObject({ by: market.operator.publicKey(), args: [id, 0, 50n, 20, 100n, [], expect.anything(), expect.anything()] })
  })

  it('moves a job on when somebody lets a deadline pass', async () => {
    for (const [state, step] of [['working', 'expire'], ['delivered', 'settle'], ['disputed', 'close']] as const) {
      const id = await post()
      market.set(id, state, { due_at: BigInt(now() + 20), winner: 0, hosts: [0], ratings: [500], commitments: [new Uint8Array(32)], bids: 1 })
      await pass(24)
      expect(market.calls.at(-1), state).toBe('post')
      await pass(4)
      expect(market.calls.at(-1), state).toBe(step)
      market.set(id, 'paid')
      await pass(2)
    }
  })

  it('awards a job again when the winner is gone, or calls it off if that takes too long', async () => {
    const id = await post()
    await host.bid(await market.job(id), { price: 50n, time: 20 })
    const again = { bids: 1, standby: 1, due_at: BigInt(now() + 3600) }
    await pass(32)
    market.set(id, 'rematch', again)
    await pass(10)
    expect(market.calls.at(-1)).toBe('award')
    market.set(id, 'rematch', { ...again, due_at: BigInt(now() - 60) })
    await pass(4)
    expect(market.calls.at(-1)).toBe('cancel')
  })

  it('goes by what the market says now, not by what it saw before', async () => {
    const id = await post()
    market.set(id, 'working', { due_at: BigInt(now() + 20) })
    await pass(10)
    market.set(id, 'delivered', { due_at: BigInt(now() + 100) })
    await pass(40)
    expect(market.calls).toEqual(['post']) // the host was in time, so nobody is punished
  })

  it('tries again when a step fails, with longer and longer breaks', async () => {
    const id = await post()
    market.set(id, 'working', { due_at: BigInt(now() - 60) })
    market.failNext = new Error('the network is busy')
    await pass(2)
    expect(market.calls).toEqual(['post'])
    expect(log.at(-1)).toContain('the network is busy')
    await pass(4)
    expect(market.calls).toEqual(['post', 'expire'])
  })

  it('is not held up by a flood of small jobs, nor holds those up for ever', async () => {
    // A transaction takes a ledger, and one account has one in each.
    const real = market.send.bind(market)
    let line: Promise<unknown> = Promise.resolve()
    const order: number[] = []
    market.send = (from, call) => {
      if (call.fn !== 'award') return real(from, call)
      const sent = line.then(() => new Promise((r) => setTimeout(r, 5000))).then(() => real(from, call))
      line = sent.then(() => order.push(market.sent.at(-1)!.args[0] as number))
      return sent
    }
    const postFor = async (lock: bigint) => {
      const { id } = await client.post({ work: { kind: 'primes', n: 100 }, budget: 100n, lock, window: 30, maxTime: 60, reviewTime: 60 })
      await host.bid(await market.job(id), { price: 50n, time: 6000 })
      return id
    }
    const flood = []
    for (let i = 0; i < 50; i++) flood.push(await postFor(200n))
    const large = await postFor(5000n)
    await pass(30 + 60)
    expect(order.length).toBeGreaterThan(6)
    expect(order.length).toBeLessThan(15) // so most of them still wait
    expect(order.indexOf(large)).toBeGreaterThanOrEqual(0)
    expect(order.indexOf(large)).toBeLessThan(4)
    expect(order).toContain(flood[0])
  }, 30_000) // it seals fifty bids, which takes a slow machine some seconds

  it('takes awards first, and then the most money and the longest wait in turn', async () => {
    const make = async (lock: bigint, state: 'open' | 'delivered', closesAt: number) => {
      const { id } = await client.post({ work: { kind: 'primes', n: 100 }, budget: 100n, lock, window: 30 })
      const job = await market.job(id)
      return { ...job, state, terms: { ...job.terms, closesAt }, bids: [{ hostId: 0 } as (typeof job.bids)[0]] }
    }
    const [richest, old, large, small] = [await make(9000n, 'delivered', 1), await make(200n, 'open', 5), await make(1000n, 'open', 9), await make(200n, 'open', 7)]
    let due = [richest, small, large, old]
    const order = []
    for (let turn = 0; due.length; turn++) {
      const next = inTurn(due, turn)
      order.push(next)
      due = due.filter((j) => j !== next)
    }
    expect(order).toEqual([large, old, small, richest])
  })

  it('finds the jobs of a market it has never seen, however many there are', async () => {
    const first = await post()
    market.set(first, 'working', { due_at: BigInt(now() - 60) })
    for (let i = 0; i < 45; i++) market.set(await post(), 'paid')
    await pass(2)
    expect(market.sent.at(-1)).toMatchObject({ fn: 'expire', args: [first] })
  })
})
