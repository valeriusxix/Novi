import { Keypair } from '@stellar/stellar-sdk'
import { beforeEach, describe, expect, it } from 'vitest'
import { sealComplaint, sealResult, type FullJob, type Work } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { MarketClient } from '@market/sdk'
import { Judge, judgeKeyFrom } from './judge.ts'

let market: FakeMarket
let client: MarketClient
let judge: Judge

beforeEach(() => {
  market = new FakeMarket()
  client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
  judge = new Judge({ market: market.contract, key: market.judge, log: () => undefined })
})

/** A job whose result was rejected. */
async function dispute(work: Work, output: unknown, change: (c: { reason: string; job: FullJob; replySecret: string }) => void = () => undefined): Promise<number> {
  const { id, full } = await client.post({ work, summary: 'Some work', budget: 100n })
  const { terms } = await market.job(id)
  market.setPaper(id, 'result', sealResult(output, market.tag(id), terms.replyKey))
  market.set(id, 'disputed')
  const complaint = { reason: 'It is wrong', job: structuredClone(full), replySecret: client.replyKey(terms.details).secret.toString(16) }
  change(complaint)
  market.setPaper(id, 'complaint', sealComplaint(complaint, market.tag(id), judgeKeyFrom(market.judge).publicKey))
  return id
}
const verdict = async (id: number) => (await judge.consider(await market.job(id)))?.payHost

describe('the stand-in judge', () => {
  const work: Work = { kind: 'primes', n: 1000 }

  it('does the work again, and sides with whoever is right', async () => {
    expect(await verdict(await dispute(work, { primes: 168, n: 1000 }))).toBe(true)
    expect(await verdict(await dispute(work, { n: 1000, primes: 167 }))).toBe(false)
    expect(await verdict(await dispute(work, 'here you go'))).toBe(false)
  })

  it('does not let a client complain about something else than it asked for', async () => {
    const good = { n: 1000, primes: 168 }
    expect(await verdict(await dispute(work, good, (c) => (c.job.work = { kind: 'primes', n: 999 })))).toBe(true)
    expect(await verdict(await dispute(work, good, (c) => (c.replySecret = '1234')))).toBe(true)
    expect(await verdict(await dispute(work, good, (c) => (c.replySecret = 'nothing')))).toBe(true)
    const id = await dispute(work, 'wrong')
    market.setPaper(id, 'complaint', new Uint8Array(200))
    expect(await verdict(id)).toBe(true)
  })

  it('sides with the client when the result was not sealed for it', async () => {
    const id = await dispute(work, 'x')
    market.setPaper(id, 'result', new Uint8Array(200))
    expect(await verdict(id)).toBe(false)
  })

  it('says nothing about work that cannot be checked by doing it again', async () => {
    const id = await dispute({ kind: 'custom', text: 'A poem' }, 'Roses are red')
    expect(await verdict(id)).toBeUndefined()
    await judge.look()
    expect(market.calls).toEqual(['post'])
  })

  it('sends its verdict once', async () => {
    const id = await dispute(work, 'wrong')
    await judge.look()
    await judge.look()
    expect(market.sent.slice(1)).toEqual([{ fn: 'judge', by: market.judge.publicKey(), args: [id, false] }])
  })
})
