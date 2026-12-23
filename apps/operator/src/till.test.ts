import { Keypair, type rpc } from '@stellar/stellar-sdk'
import type { PaymentPayload } from '@x402/core/types'
import { beforeEach, describe, expect, it } from 'vitest'
import { calls, KeyCaller, TxUnknownError, type TxRef } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { Journal } from './journal.ts'
import { Till } from './till.ts'
import { RequestError } from './util.ts'

let market: FakeMarket
let journal: Journal
let till: Till
/** What the network says about a transaction. The rest it has never heard of, and could still come. */
let fates: Record<string, 'SUCCESS' | 'FAILED'>
/** What the x402 library makes of the next payment. */
let settled: { success: boolean; errorReason?: string }
const payer = Keypair.random().publicKey()
const now = () => Math.floor(Date.now() / 1000)
const tx = (hash: string): TxRef => ({ hash, maxTime: now() + 60 })
const payment = {} as PaymentPayload

beforeEach(() => {
  market = new FakeMarket()
  journal = new Journal()
  fates = {}
  settled = { success: true }
  const getTransaction = async (hash: string) => ({ status: fates[hash] ?? 'NOT_FOUND', oldestLedgerCloseTime: 0, latestLedgerCloseTime: now() })
  const contract = Object.assign(market.contract, { server: { getTransaction } as unknown as rpc.Server })
  till = new Till({ market: contract, operator: new KeyCaller(market.operator), sponsor: new KeyCaller(Keypair.random()), journal, log: () => undefined })
  let n = 0
  const inner = till as unknown as { scheme: unknown; onSigned: (tx: TxRef) => void }
  inner.scheme = {
    getExtra: () => ({}),
    verify: async () => ({ isValid: true, payer }),
    settle: async () => {
      const ref = tx(`pay${++n}`)
      inner.onSigned(ref)
      return { ...settled, transaction: settled.success ? ref.hash : '', network: 'stellar:testnet', payer }
    },
  }
})

const topUp = async () => till.take(payment, await till.price(20n), (spend) => spend(calls.topUpPaid(0, 20n)))

describe('taking a payment', () => {
  it('uses it, and forgets about it', async () => {
    const { receipt } = await topUp()
    expect(receipt).toMatchObject({ success: true, transaction: 'pay1' })
    expect(market.calls).toEqual(['top_up_paid'])
    expect(journal.all).toEqual([])
  })

  it('sends it back when it cannot be used', async () => {
    const refused = till.take(payment, await till.price(20n), async () => {
      throw new RequestError(409, 'bidding is over')
    })
    await expect(refused).rejects.toThrow('bidding is over. Your payment was sent back (tx1).')
    expect(market.sent).toMatchObject([{ fn: 'refund_paid', args: [payer, 20n] }])
    expect(journal.all).toEqual([])
  })

  it('does not send it back while it may have been used', async () => {
    market.failNext = new TxUnknownError(tx('tx1'), 'the network does not answer')
    await expect(topUp()).rejects.toThrow(/does not say yet/)
    expect(market.calls).toEqual([])
    expect(journal.all).toMatchObject([{ payer, amount: '20', tx: { hash: 'pay1' }, use: { hash: 'tx1' } }])
  })

  it('takes one that arrived although the library stopped waiting, and no other', async () => {
    settled = { success: false, errorReason: 'timed out' }
    await expect(topUp()).rejects.toThrow('the payment was not accepted: timed out')
    expect(market.calls).toEqual([])
    fates.pay2 = 'SUCCESS'
    expect((await topUp()).receipt).toMatchObject({ success: true, transaction: 'pay2' })
    expect(market.calls).toEqual(['top_up_paid'])
    // The first may still arrive, and is looked after then.
    expect(journal.all).toMatchObject([{ tx: { hash: 'pay1' } }])
    fates.pay1 = 'SUCCESS'
    await till.recover()
    expect(market.calls).toEqual(['top_up_paid', 'refund_paid'])
    expect(journal.all).toEqual([])
  })
})

describe('looking after payments that were left halfway', () => {
  const left = async (paid?: 'SUCCESS' | 'FAILED', use?: 'SUCCESS' | 'FAILED' | 'unclear') => {
    journal.add({ payer, amount: '20', tx: tx('pay') })
    if (paid) fates.pay = paid
    if (use) journal.using('pay', tx('use'))
    if (use && use !== 'unclear') fates.use = use
    await till.recover()
    return [market.calls, journal.all.length]
  }

  it('sends back what was never used', async () => expect(await left('SUCCESS')).toEqual([['refund_paid'], 0]))
  it('sends back what was used in vain', async () => expect(await left('SUCCESS', 'FAILED')).toEqual([['refund_paid'], 0]))
  it('leaves alone what was used', async () => expect(await left('SUCCESS', 'SUCCESS')).toEqual([[], 0]))
  it('forgets what never arrived', async () => expect(await left('FAILED')).toEqual([[], 0]))
  it('waits when the network does not know', async () => {
    expect(await left()).toEqual([[], 1])
    journal.done('pay')
    expect(await left('SUCCESS', 'unclear')).toEqual([[], 1])
  })

  it('keeps out of the way of a request that is dealing with one', async () => {
    fates.pay1 = 'SUCCESS'
    await till.take(payment, await till.price(20n), async (spend) => {
      await till.recover()
      expect(market.calls).toEqual([])
      return spend(calls.topUpPaid(0, 20n))
    })
    expect(market.calls).toEqual(['top_up_paid'])
  })
})
