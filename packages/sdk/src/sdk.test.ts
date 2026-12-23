import { Keypair } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { budgetTag, CLIENT, detailsHash, openJob, openOffer, sealKeyFrom, type Work } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { coreSecondsIn, HostClient, MarketClient, roundLock, summarize } from './index.ts'

const xlm = 10_000_000n
const work: Work = { kind: 'custom', text: 'Name the largest moon of Saturn.' }

describe('what a posting gives away', () => {
  it('locks a round sum with room above the budget, and the same one for many budgets', () => {
    for (const budget of [1n, 7n, 3n * xlm, 41_234_567n, 990n * xlm]) {
      const lock = roundLock(budget)
      expect(lock * 5n).toBeGreaterThanOrEqual(budget * 6n)
      expect(String(lock)).toMatch(/^[125]0+$/)
    }
    expect(new Set([20n, 25n, 30n, 41n].map((n) => roundLock((n * xlm) / 10n)))).toEqual(new Set([5n * xlm]))
  })

  it('says the kind and the rough size of the work, and hosts can read it', () => {
    const [a, b] = [170_000_000, 200_000_000].map((n) => summarize({ kind: 'primes', n }))
    expect(a).toEqual(b)
    expect(coreSecondsIn(a.text)).toBe(2)
    expect(coreSecondsIn(summarize({ kind: 'hash', input: 'my secret', rounds: 1 }).text)).toBe(1)
    expect(summarize({ kind: 'hash', input: 'my secret', rounds: 1 }).text).not.toContain('secret')
    expect(coreSecondsIn('about 0 core-seconds, or about lots')).toBeUndefined()
  })
})

describe('a client', () => {
  it('seals the budget until the beacon, and the job for the operator', async () => {
    const market = new FakeMarket()
    const client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    const { id, full } = await client.post({ work, summary: 'A question', budget: 3n * xlm, window: 60 })
    const job = await market.job(id)
    expect(job.terms).toMatchObject({ summary: 'A question', lock: 5n * xlm, weights: { price: 50, rating: 30, time: 20 }, fallback: true })

    const operator = sealKeyFrom(market.operator.rawSecretKey())
    const sealed = { commitment: job.terms.budget, box: (await market.sealed(id, CLIENT))! }
    const about = { tag: budgetTag(market.id, job.client, job.terms.details), who: CLIENT, round: job.round }
    expect(market.beacon.signature(job.round)).toBeUndefined() // not out yet
    const later = market.beacon.signature(job.round, Date.now() + 120_000)!
    expect(openOffer(sealed, about, operator, later)).toMatchObject({ opened: { price: 3n * xlm } })
    expect(openOffer(sealed, about, sealKeyFrom(Keypair.random().rawSecretKey()), later)).not.toHaveProperty('opened')
    expect(openJob((await market.paper(id, 'job'))!, job.client, job.terms.details, operator)).toEqual(full)
    expect(detailsHash(full)).toEqual(job.terms.details)
  })

  it('refuses a posting that cannot work, before anything is sent', async () => {
    const market = new FakeMarket()
    const client = new MarketClient({ market: market.contract, key: Keypair.random() })
    await expect(client.post({ work, budget: 0n })).rejects.toThrow(/more than nothing/)
    await expect(client.post({ work, budget: 5n, lock: 4n })).rejects.toThrow(/cover the budget/)
    await expect(client.post({ work: { kind: 'primes', n: 1 }, budget: 5n })).rejects.toThrow(/whole number/)
    expect(market.sent).toEqual([])
  })

  it('reads the result, and nobody else does', async () => {
    const market = new FakeMarket()
    const beacon = market.beacon.info()
    const client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon })
    const host = new HostClient({ market: market.contract, key: Keypair.random(), beacon })
    await host.register('Host', 'A desk')
    const { id } = await client.post({ work, budget: xlm })
    await host.deliver(await market.job(id), { answer: 'Titan' })
    const job = await market.job(id)
    expect(await client.result(job)).toEqual({ output: { answer: 'Titan' } })
    expect(await new MarketClient({ market: market.contract, key: Keypair.random() }).result(job)).toBeUndefined()
  })
})
