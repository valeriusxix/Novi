import { Keypair } from '@stellar/stellar-sdk'
import { beforeEach, describe, expect, it } from 'vitest'
import { best, checkEvidence, type AwardArgs, type Job, type Limits, type Offer } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import type { Prover, Slot } from '@market/prover'
import { HostClient, MarketClient } from '@market/sdk'
import { workOutAward } from './award.ts'

const work = { kind: 'primes', n: 100 } as const
let market: FakeMarket
let client: MarketClient
let hosts: HostClient[]
/** What the prover was last asked. The real one is tested in packages/prover. */
let asked: { limits: Limits; slots: Slot[] }
const prover: Pick<Prover, 'prove'> = {
  prove: async (job) => {
    asked = job
    const winner = best(job.slots.map((s) => ('opened' in s ? { offer: s.opened, rating: s.rating } : undefined)), job.limits)
    const won = winner === undefined ? undefined : (job.slots[winner] as { opened: Offer }).opened
    return { winner, price: won?.price ?? 0n, time: won?.time ?? 0, proof: new Uint8Array(256) }
  },
}

const award = async (job: Job) => workOutAward(job, market.beacon.signature(job.round, Date.now() + 9e6)!, { market: market.contract, sealKey: market.operatorSeal, prover })

beforeEach(async () => {
  market = new FakeMarket()
  const beacon = market.beacon.info()
  client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon })
  hosts = Array.from({ length: 3 }, () => new HostClient({ market: market.contract, key: Keypair.random(), beacon }))
  for (const h of hosts) await h.register('A host', 'A machine')
})

/** A job with these bids. */
async function withBids(offers: Offer[], standby = true): Promise<number> {
  const { id } = await client.post({ work, budget: 100n, maxTime: 600 })
  for (const [i, offer] of offers.entries()) await hosts[i].bid(await market.job(id), offer, standby)
  return id
}

describe('awarding a job', () => {
  it('opens every bid, and hands the job to the winner alone', async () => {
    const id = await withBids([{ price: 90n, time: 60 }, { price: 50n, time: 60 }, { price: 101n, time: 1 }])
    const outcome = (await award(await market.job(id))) as AwardArgs
    expect(outcome).toMatchObject({ winner: 1, price: 50n, time: 60, budget: 100n, unreadable: [] })
    expect(asked.limits).toEqual({ budget: 100n, maxTime: 600, weights: { price: 50, rating: 30, time: 20 } })

    market.setPaper(id, 'handover', outcome.handover)
    const job = await market.job(id)
    expect((await hosts[1].handover(job))?.work).toEqual(work)
    expect(await hosts[0].handover(job)).toBeUndefined()
  })

  it('leaves out a bid that does not open, and shows why', async () => {
    const id = await withBids([{ price: 10n, time: 60 }, { price: 50n, time: 60 }])
    const box = (await market.sealed(id, 0))!.slice()
    box[100] ^= 1
    market.setBox(id, 0, box)
    const job = await market.job(id)
    const outcome = (await award(job)) as AwardArgs
    expect(outcome.winner).toBe(1)
    expect(outcome.unreadable.map((u) => u.slot)).toEqual([0])
    const { sealKey } = await market.config()
    const signature = market.beacon.signature(job.round, Date.now() + 9e6)!
    expect(checkEvidence({ commitment: job.bids[0].commitment, box }, { tag: market.tag(id), who: 0, round: job.round }, sealKey, signature, outcome.unreadable[0])).toBe(true)
  })

  it('goes to the next best that stands by, once the winner is gone', async () => {
    const id = await withBids([{ price: 90n, time: 60 }, { price: 50n, time: 60 }, { price: 70n, time: 60 }])
    market.set(id, 'rematch', { tried: 0b010, standby: 0b110 })
    expect(await award(await market.job(id))).toMatchObject({ winner: 2, price: 70n })
    expect(asked.slots.map((s) => 'opened' in s)).toEqual([false, false, true])
  })

  it('finds no winner when every bid is too high, and hands nothing over', async () => {
    const id = await withBids([{ price: 101n, time: 60 }])
    const outcome = (await award(await market.job(id))) as AwardArgs
    expect(outcome.winner).toBeUndefined()
    expect(outcome.handover).toHaveLength(0)
  })

  it('does not fall over a winner whose key is no key', async () => {
    const id = await withBids([{ price: 50n, time: 60 }])
    const real = market.host.bind(market)
    market.host = async (n) => ({ ...(await real(n)), boxKey: new Uint8Array(32).fill(255) })
    expect(((await award(await market.job(id))) as AwardArgs).handover).toHaveLength(0)
  })

  it('says what is wrong with a posting that cannot be awarded', async () => {
    const id = await withBids([{ price: 50n, time: 60 }])
    const raw = await market.job(id)
    expect(await award({ ...raw, escrow: 99n })).toEqual({ problem: 'the budget is more than was locked' })
    expect(await award({ ...raw, terms: { ...raw.terms, kind: 'hash' } })).toEqual({ problem: 'it is another kind of work than it said' })
    expect(await award({ ...raw, terms: { ...raw.terms, replyKey: new Uint8Array(32).fill(255) } })).toEqual({ problem: 'no result can be sealed for its client' })
    expect(await award({ ...raw, client: hosts[0].key.publicKey() })).toEqual({ problem: 'the budget does not open' })
    market.setPaper(id, 'job', new Uint8Array(100))
    expect(await award(raw)).toEqual({ problem: 'the sealed job does not open, or is no job' })
  })

  it('hands nobody a job that is more work than it said, as handing it back would cost the host', async () => {
    const { id } = await client.post({ work: { kind: 'primes', n: 200_000_000 }, summary: 'Count prime numbers, about 1 core-second of work.', budget: 100n, maxTime: 600 })
    await hosts[0].bid(await market.job(id), { price: 50n, time: 60 })
    expect(await award(await market.job(id))).toEqual({ problem: 'it is more work than it said' })
  })
})
