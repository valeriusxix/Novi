import { afterEach, describe, expect, it, vi } from 'vitest'
import { newSalt, TxUnknownError, type AwardArgs } from '../../../packages/core/src/index.ts'
import { HOST_URL, honestHost, hostKey, makeRelay, ORDER, PRICE, sleep, startJob, voucher } from './testkit.ts'

/** How the relay holds auctions, and what it does when one does not go to plan. */

const setup = (opts: Parameters<typeof makeRelay>[1] = {}) => makeRelay({ current: honestHost(new Map(), { output: { n: 1000, primes: 168 } }) }, opts)
afterEach(() => void vi.useRealTimers())

describe('an auction', () => {
  it('goes to the lowest price, and the host is paid what the runner-up asked', async () => {
    const { relay, open, bids, auctions, calls } = await setup()
    bids.splice(0, 1, { hostId: 4, price: 90n }, { hostId: 0, price: 70n }, { hostId: 2, price: 80n })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey(), { maxPricePerSec: '100' })
    expect(job).toMatchObject({ state: 'pending', auction: 0, hostId: 0, pricePerSec: '80' })
    // The voucher is for that price.
    const done = await relay.pay(job.jobId, key.publicKey(), 80n, voucher(key, id, 80n))
    expect(done.receipt?.receipt).toMatchObject({ auction: 0, hostId: 0, pricePerSec: '80', amount: '80', jobHash: auctions[0].job })
    await sleep(5)
    expect(calls).toEqual(['pay 80'])
  })

  it('leaves out a bid that cannot be opened, and shows the evidence', async () => {
    const { relay, open, bids, auctions, chain } = await setup()
    bids.unshift({ hostId: 3, price: 5n, broken: true })
    const award = chain.award
    let sent: AwardArgs | undefined
    chain.award = (id, args) => award(id, (sent = args))
    const { id, key } = open()
    await expect(startJob(relay, id, key.publicKey())).resolves.toMatchObject({ hostId: 0, pricePerSec: PRICE.toString() })
    expect(auctions[0].bids.map((b) => b.unreadable)).toEqual([true, false])
    expect(sent!.unreadable).toEqual([{ slot: 0, shared: expect.any(Uint8Array), proof: expect.any(Uint8Array) }])
  })

  it('without a bid below the maximum ends the job, which costs nothing', async () => {
    const { relay, open, bids, auctions } = await setup()
    bids[0].price = PRICE + 1n
    const [a, b] = [open(), open()]
    await expect(startJob(relay, a.id, a.key.publicKey())).resolves.toMatchObject({ state: 'failed', stopReason: 'no host offered to do it for that price', cumulative: '0' })
    bids.length = 0
    await expect(startJob(relay, b.id, b.key.publicKey())).resolves.toMatchObject({ state: 'failed' })
    expect(auctions.map((x) => x.state)).toEqual(['no-winner', 'no-winner'])
  })

  it('does not tell anyone the prices that lost', async () => {
    const log: string[] = []
    const { relay, open, bids } = await setup({ log: (m) => log.push(m) })
    bids.splice(0, 1, { hostId: 0, price: 7_001n }, { hostId: 1, price: 7_002n }, { hostId: 2, price: 7_003n })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    const all = JSON.stringify([job, log, relay.info(), relay.txs])
    expect(all).toContain('7002') // what the winner is paid
    expect(all).not.toMatch(/7001|7003/) // what it asked, and what the third asked
  })

  it('is awarded once when the relay did not learn what became of its transaction', async () => {
    const { relay, open, chain } = await setup()
    const award = chain.award
    let sent = 0
    chain.award = async (id, args) => {
      sent++
      await award(id, args)
      throw new TxUnknownError({ hash: 'tx', maxTime: 1 }, 'the RPC went away')
    }
    const { id, key } = open()
    await expect(startJob(relay, id, key.publicKey())).resolves.toMatchObject({ state: 'pending', hostId: 0 })
    expect(sent).toBe(1)
  }, 10_000)
})

describe('a job whose auction is on', () => {
  it('is the only one on its channel, and asking for it again changes nothing', async () => {
    const { relay, open, auctions } = await setup()
    const { id, key } = open()
    const signer = key.publicKey()
    const first = await relay.createJob(id, signer, ORDER)
    expect(first).toMatchObject({ state: 'bidding', cumulative: '0' })
    expect(await relay.createJob(id, signer, ORDER)).toMatchObject({ jobId: first.jobId })
    await expect(relay.createJob(id, signer, { ...ORDER, salt: newSalt() })).rejects.toMatchObject({ status: 409, message: /auction is on/ })
    await expect(relay.pay(first.jobId, signer, PRICE, voucher(key, id, PRICE))).rejects.toMatchObject({ status: 409 })
    await expect(relay.close(id, signer, { voucher: { amount: 0n, sig: voucher(key, id, 0n) } })).rejects.toMatchObject({ status: 409 })
    await startJob(relay, id, signer)
    expect(auctions).toHaveLength(1)
  })

  it('counts against what one address, and everyone together, may have going', async () => {
    const { relay, open } = await setup({ maxAuctions: 2 })
    const [a, b, c, d] = [open(), open(), open(), open()]
    const ask = (x: typeof a, client?: string) => relay.createJob(x.id, x.key.publicKey(), { ...ORDER, salt: newSalt() }, client)
    await ask(a, 'one')
    await expect(ask(b, 'one')).rejects.toMatchObject({ status: 429 })
    await ask(c, 'two')
    await expect(ask(d, 'three')).rejects.toMatchObject({ status: 503, message: /too many auctions/ })
  })

  it('needs an order that makes sense', async () => {
    const { relay, open, auctions } = await setup({ maxJobSeconds: 60 })
    const { id, key } = open()
    for (const bad of [{ salt: 'x' }, { maxPricePerSec: '0' }, { maxPricePerSec: 5 as never }, { maxPricePerSec: '1e3' }, { maxSeconds: 0 }, { maxSeconds: 61 }, { maxSeconds: 1.5 }, { spec: { kind: 'shell' } as never }]) {
      await expect(relay.createJob(id, key.publicKey(), { ...ORDER, ...bad }), JSON.stringify(bad)).rejects.toMatchObject({ status: 400 })
    }
    // More than the channel holds for even one second.
    await expect(relay.createJob(id, key.publicKey(), { ...ORDER, maxPricePerSec: '10000001' })).rejects.toMatchObject({ status: 402 })
    expect(auctions).toHaveLength(0)
  })

  it('is not paid for past the seconds it was auctioned for', async () => {
    const { relay, open } = await makeRelay({ current: honestHost(new Map()) })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey(), { maxSeconds: 1 })
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    await expect(relay.pay(job.jobId, key.publicKey(), 2n * PRICE, voucher(key, id, 2n * PRICE))).rejects.toMatchObject({ status: 402, message: /at most 1 seconds/ })
  })
})

describe('a winner', () => {
  it('that the relay cannot reach costs the renter nothing, and forfeits its stake if it never confirmed', async () => {
    const { relay, open, bids, behaviour, calls } = await setup()
    bids.splice(0, 1, { hostId: 9, price: 1n })
    behaviour.accepts = false
    const { id, key } = open()
    await expect(startJob(relay, id, key.publicKey())).resolves.toMatchObject({ state: 'failed', stopReason: 'the host that won cannot be reached' })
    await relay.sweep()
    expect(calls).toEqual([]) // it still has time to confirm
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 135_000 })
    await relay.sweep()
    expect(calls).toEqual(['forfeit 0'])
    expect(relay.counts.payouts).toBe(0)
  })

  it('that confirmed owes nothing when the renter never pays', async () => {
    const { relay, open, calls } = await setup({ pendingTimeoutMs: 20 })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    await sleep(30)
    await relay.sweep()
    await sleep(5)
    expect(await relay.poll(job.jobId, key.publicKey())).toMatchObject({ state: 'failed', stopReason: 'never paid' })
    expect(calls).toEqual(['unpaid 0'])
  })

  it('is let go when the relay stopped between the award and the job', async () => {
    const before = await setup()
    const { id, key } = before.open()
    await startJob(before.relay, id, key.publicKey())
    const { relay } = await makeRelay({ current: honestHost(new Map()) }, {}, before)
    await relay.tidyUp()
    await sleep(5)
    expect(before.calls).toEqual(['unpaid 0'])
    await relay.announce(hostKey.publicKey(), HOST_URL)
    await expect(startJob(relay, id, key.publicKey())).resolves.toMatchObject({ state: 'pending', auction: 1 })
  })
})
