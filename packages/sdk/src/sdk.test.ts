import { Address, Keypair, nativeToScVal, xdr, type rpc } from '@stellar/stellar-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { budgetTag, CLIENT, detailsHash, KeyCaller, openJob, openOffer, sealHandover, sealKeyFrom, signsTransfer, SponsoredCaller, XLM_SAC_TESTNET, type Work } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { checkLeftOut, coreSecondsIn, HostClient, MarketClient, OperatorError, roundLock, sponsoredBy, summarize } from './index.ts'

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

    const operator = market.operatorSeal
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

describe('a host', () => {
  const nobody = new Uint8Array(32).fill(255) // no key at all
  let market: FakeMarket
  let host: HostClient
  let id: number
  beforeEach(async () => {
    market = new FakeMarket()
    const beacon = market.beacon.info(['http://beacon.test'])
    const client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon })
    host = new HostClient({ market: market.contract, key: Keypair.random(), beacon })
    await host.register('Host', 'A desk')
    id = (await client.post({ work, budget: xlm })).id
  })

  it('does not bid for a job that nobody could deliver, and hands back one that it won', async () => {
    const real = await market.job(id)
    const job = { ...real, terms: { ...real.terms, replyKey: nobody } }
    await expect(host.bid(job, { price: 1n, time: 1 })).rejects.toThrow('cannot deliver')
    expect(market.calls).toEqual(['register', 'post'])
    const full = { work, salt: 'ab'.repeat(32) }
    market.setPaper(id, 'handover', sealHandover(full, market.tag(id), host.boxKey.publicKey))
    expect(await host.handover({ ...real, terms: { ...real.terms, details: detailsHash(full) } })).toEqual(full)
    expect(await host.handover({ ...job, terms: { ...job.terms, details: detailsHash(full) } })).toBeUndefined()
  })

  it('can check whether the operator had a reason to leave a bid out', async () => {
    const other = new HostClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    await other.register('Another', 'A desk')
    for (const h of [host, other]) await h.bid(await market.job(id), { price: 5n, time: 5 })
    const { round, bids } = await market.job(id)
    const signature = market.beacon.signature(round, Date.now() + 9e6)!
    const beacon = { signature: async () => signature }
    const about = (who: number) => ({ tag: market.tag(id), who, round })
    expect(await checkLeftOut(market.contract, await market.job(id), beacon)).toEqual([])

    // The first box is broken, and the operator shows it. The second opens, so it can show nothing.
    const box = (await market.sealed(id, 0))!.slice()
    box[130] ^= 1
    market.setBox(id, 0, box)
    const said = openOffer({ commitment: bids[0].commitment, box }, about(0), market.operatorSeal, signature)
    if (!('evidence' in said)) throw new Error('it should not open')
    market.leaveOut(id, 0, said.evidence)
    market.leaveOut(id, 1, said.evidence)
    expect(await checkLeftOut(market.contract, await market.job(id), beacon)).toEqual([
      { hostId: 0, fair: true },
      { hostId: 1, fair: false },
    ])
    market.sealed = async () => undefined // gone from the chain's short-term storage
    expect(await checkLeftOut(market.contract, await market.job(id), beacon)).toMatchObject([{ fair: undefined }, { fair: undefined }])
  })
})

describe('paying over x402', () => {
  it('signs a payment to the market and nothing else, whatever the RPC says there is to sign', async () => {
    const [me, market, thief] = [Keypair.random(), new FakeMarket(), Keypair.random().publicKey()]
    const transfer = (to: string, amount: bigint, fn = 'transfer') =>
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: Buffer.alloc(32),
        nonce: 1n,
        signatureExpirationLedger: 1,
        invocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            new xdr.InvokeContractArgs({ contractAddress: new Address(XLM_SAC_TESTNET).toScAddress(), functionName: fn, args: [new Address(me.publicKey()).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })] }),
          ),
          subInvocations: [],
        }),
      })
    const ok = (p: xdr.HashIdPreimageSorobanAuthorization) => signsTransfer(xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(p).toXdr('base64'), { from: me.publicKey(), to: market.id, most: 100n })
    expect([ok(transfer(market.id, 100n)), ok(transfer(thief, 100n)), ok(transfer(market.id, 101n)), ok(transfer(market.id, 100n, 'approve'))]).toEqual([true, false, false, false])
  })
})

describe('calls that the operator sends', () => {
  it('are sent by the account itself when the operator has no room, and only then', async () => {
    const theirs = vi.spyOn(SponsoredCaller.prototype, 'call')
    const own = vi.spyOn(KeyCaller.prototype, 'call').mockResolvedValue({ hash: 'own' })
    const call = () => sponsoredBy('https://operator.example', Keypair.random()).call({} as rpc.Server, 'C', { fn: 'deliver', args: [] })
    try {
      theirs.mockResolvedValue({ hash: 'theirs' })
      expect((await call()).hash).toBe('theirs')
      theirs.mockRejectedValue(new OperatorError(409, 'the market refused: it is too late'))
      await expect(call()).rejects.toThrow('too late')
      expect(own).not.toHaveBeenCalled()
      theirs.mockRejectedValue(new OperatorError(503, 'too many calls are waiting'))
      expect((await call()).hash).toBe('own')
      own.mockRejectedValue(new Error('there is no such account'))
      await expect(call()).rejects.toThrow('too many calls are waiting')
    } finally {
      vi.restoreAllMocks()
    }
  })
})
