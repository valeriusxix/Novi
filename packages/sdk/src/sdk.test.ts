import { Address, Keypair, nativeToScVal, StrKey, xdr, type rpc } from '@stellar/stellar-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { budgetTag, CLIENT, coreSecondsIn, detailsHash, KeyCaller, openComplaint, openJob, openOffer, sealHandover, sealKeyFrom, signCallUntried, signsTransfer, SponsoredCaller, summarize, TxRejectedError, XLM_SAC_TESTNET, type SignedCall, type Work } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { checkLeftOut, HostClient, lockFor, MarketClient, OperatorError, sponsoredBy } from './index.ts'
import { postOverX402 } from './x402.ts'

const xlm = 10_000_000n
const work: Work = { kind: 'custom', text: 'Name the largest moon of Saturn.' }

describe('what a posting gives away', () => {
  const config = { minLock: xlm, postFee: xlm / 10n }

  it('locks a round sum with room above the budget and the price of posting', () => {
    for (const budget of [1n, 7n, 3n * xlm, 41_234_567n, 990n * xlm]) {
      for (const larger of [false, true]) {
        const lock = lockFor(budget, config, { larger })
        expect(lock * 5n).toBeGreaterThanOrEqual(budget * 6n)
        expect(lock - config.postFee).toBeGreaterThanOrEqual(budget)
        expect(lock).toBeGreaterThanOrEqual(config.minLock)
        expect(String(lock)).toMatch(/^[125]0+$/)
      }
    }
    expect(lockFor(3n * xlm, config, { larger: true, most: 9n * xlm })).toBe(5n * xlm) // the most that its owner allows
    expect(lockFor(xlm, { minLock: 1n, postFee: 40n * xlm }, { larger: false })).toBe(50n * xlm)
  })

  it('locks the same sum for budgets that are far apart, as chance decides', () => {
    const drawn = new Set(Array.from({ length: 200 }, () => lockFor(3n * xlm, config)))
    expect(drawn).toEqual(new Set([5n * xlm, 10n * xlm]))
    for (const seen of [10n * xlm, 20n * xlm, 50n * xlm]) {
      const behind = []
      for (let budget = xlm / 2n; budget < seen; budget += xlm / 10n) if ([false, true].some((larger) => lockFor(budget, config, { larger }) === seen)) behind.push(Number(budget))
      expect(Math.max(...behind) / Math.min(...behind), String(seen)).toBeGreaterThan(3.9)
    }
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
    expect(job.terms).toMatchObject({ summary: 'A question', lock: expect.toSatisfy((lock: bigint) => lock === 5n * xlm || lock === 10n * xlm), minRating: 0, weights: { price: 50, rating: 30, time: 20 }, fallback: true })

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
    await expect(client.post({ work, budget: 50n, lock: 50n })).rejects.toThrow(/cover the budget and the 0.0000001 XLM that posting costs/)
    await expect(client.post({ work: { kind: 'custom', text: '月'.repeat(2000) }, budget: 5n })).rejects.toThrow(/bytes/)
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

describe('a posting whose answer gets lost', () => {
  let market: FakeMarket
  let client: MarketClient
  beforeEach(() => {
    market = new FakeMarket()
    client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
  })
  afterEach(() => vi.useRealTimers())

  it('is found in the market, so that nobody pays twice', async () => {
    await client.post({ work, budget: xlm })
    market.loseNext = new Error('socket hang up')
    const { id, full } = await client.post({ work, budget: xlm })
    expect(id).toBe(1)
    expect((await market.job(id)).terms.details).toEqual(detailsHash(full))
    expect(market.calls).toEqual(['post', 'post'])
  })

  it('is over at once if it was refused, and otherwise says that nobody knows', async () => {
    for (const no of [new TxRejectedError('it has no money'), new OperatorError(409, 'the market refused')]) {
      market.failNext = no
      await expect(client.post({ work, budget: xlm })).rejects.toBe(no)
    }
    vi.useFakeTimers()
    for (const maybe of [new Error('socket hang up'), new OperatorError(502, 'the operator does not know')]) {
      market.failNext = maybe
      const outcome = client.post({ work, budget: xlm }).catch((e: Error) => e.message)
      await vi.advanceTimersByTimeAsync(40_000)
      expect(await outcome).toMatch(/not certain whether the job was posted.*before you post it again/)
    }
    expect(market.calls).toEqual([])
  })

  it('over x402 goes by the market, and not by what the operator says it did', async () => {
    Object.assign(market.contract, { server: { getLatestLedger: async () => ({ sequence: 100 }) } })
    let honest = true
    const operator = async (_: unknown, init?: RequestInit) => {
      const call = JSON.parse(String(init?.body)) as SignedCall
      if (honest) await market.send({ address: 'operator' }, { fn: call.fn, args: call.args.map((v) => xdr.ScVal.fromXdr(v, 'base64')) })
      return Response.json({ job: 99, hash: 'made up' })
    }
    const opts = { operator: 'https://operator.example', fetch: operator as typeof fetch }
    expect((await postOverX402(client, { work, budget: xlm }, opts)).id).toBe(0)
    honest = false
    vi.useFakeTimers()
    const outcome = postOverX402(client, { work, budget: xlm }, opts).catch((e: Error) => e.message)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(await outcome).toMatch(/not certain/)
  })
})

describe('a client that rejects a result', () => {
  it('needs no copy of the job, and is not misled by a wrong one', async () => {
    const market = new FakeMarket()
    const key = Keypair.random()
    const beacon = market.beacon.info()
    const { id, full } = await new MarketClient({ market: market.contract, key, beacon }).post({ work, budget: xlm })
    const other = await new MarketClient({ market: market.contract, key, beacon }).post({ work: { kind: 'custom', text: 'Another job' }, budget: xlm })
    const job = await market.job(id)

    // The same account on another machine, which has nothing but its key.
    const client = new MarketClient({ market: market.contract, key, beacon })
    expect(await client.full(job)).toEqual(full)
    expect(await new MarketClient({ market: market.contract, key: Keypair.random(), beacon }).full(job)).toBeUndefined()
    for (const kept of [undefined, full, other.full]) {
      await client.reject(job, 'It is wrong', kept)
      const said = openComplaint((await market.paper(id, 'complaint'))!, market.tag(id), market.judgeSeal)
      expect(said).toEqual({ reason: 'It is wrong', job: full, replySecret: client.replyKey(job.terms.details).secret.toString(16) })
    }
    market.setPaper(id, 'job', undefined)
    await expect(client.reject(job, 'It is wrong')).rejects.toThrow('without it the judge cannot decide')
  })

  it('seals what it says for the judge that the job was posted with', async () => {
    const market = new FakeMarket()
    const client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    const then = market.judgeSeal
    const { id } = await client.post({ work, budget: xlm })
    market.judgeSeal = new FakeMarket().judgeSeal
    await client.reject(await market.job(id), 'It is wrong')
    expect(openComplaint((await market.paper(id, 'complaint'))!, market.tag(id), then)?.reason).toBe('It is wrong')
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

  /** Our host wins a job of this kind, and is handed it. */
  async function win(asked: Work): Promise<{ job: Awaited<ReturnType<FakeMarket['job']>>; client: MarketClient }> {
    const client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    const posted = await client.post({ work: asked, summary: asked.kind === 'custom' ? 'Some work' : undefined, budget: xlm })
    await host.bid(await market.job(posted.id), { price: 1n, time: 60 })
    market.set(posted.id, 'working', { winner: 0 })
    market.setPaper(posted.id, 'handover', sealHandover(posted.full, market.tag(posted.id), host.boxKey.publicKey))
    return { job: await market.job(posted.id), client }
  }

  it('delivers a result in the form that the judge compares, or is told before it costs anything', async () => {
    const primes = await win({ kind: 'primes', n: 1000 })
    for (const no of ['I counted 168', '', { n: 5, primes: 3 }]) await expect(host.deliver(primes.job, no)).rejects.toThrow('It has to be the number of primes')
    expect(market.calls).not.toContain('deliver')
    await host.deliver(primes.job, ' 168 ')
    expect(await primes.client.result(await market.job(primes.job.id))).toEqual({ output: { n: 1000, primes: 168 } })
    const words = await win(work)
    await expect(host.deliver(words.job, 'x'.repeat(9000))).rejects.toThrow('behind a link')
    await host.deliver(words.job, 'Titan')
    expect(await words.client.result(await market.job(words.job.id))).toEqual({ output: 'Titan' })
  })

  it('pays to hand a job back, and asks the judge only if it has something to say', async () => {
    const fair = (await win(work)).job
    expect(await host.handBack(fair.id)).toMatchObject({ claimed: false })
    expect(market.sent.at(-1)).toMatchObject({ fn: 'hand_back', args: [fair.id, null] })
    const reason = (await win(work)).job
    expect(await host.handBack(reason.id, 'It is not what it said')).toMatchObject({ claimed: true })
    const wrong = (await win(work)).job
    market.setPaper(wrong.id, 'handover', new Uint8Array(100))
    expect(await host.open(wrong)).toEqual({ problem: 'what was handed over does not open, or is no job' })
    expect(await host.handBack(wrong.id)).toMatchObject({ claimed: true })
    expect(await market.claim(wrong.id, 0)).toMatchObject({ handover: new Uint8Array(100) })
  })

  it('looks again for a job that is not there yet, before it hands it back at a price', async () => {
    const { job } = await win(work)
    const letter = (await market.paper(job.id, 'handover'))!
    let asked = 0
    market.paper = async () => (++asked < 3 ? undefined : letter)
    vi.useFakeTimers()
    try {
      const found = host.open(job)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await found).toMatchObject({ full: { work } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('puts up the bond that the market asks for, and signs for no more', async () => {
    market.hostBond = 77n
    const send = vi.spyOn(market, 'send')
    const another = new HostClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    await another.register('Another', 'A desk')
    expect(send.mock.calls[0][1]).toMatchObject({ fn: 'register', pays: 77n })
  })

  it('goes by the number that the market has for it, and not by what the operator says', async () => {
    const market = new FakeMarket()
    const send = market.send.bind(market)
    vi.spyOn(market, 'send').mockImplementation(async (from, call) => ({ ...(await send(from, call)), returnValue: 0 }))
    const [first, second] = [0, 1].map(() => new HostClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() }))
    await first.register('First', 'A desk')
    expect(await second.register('Second', 'A desk')).toMatchObject({ id: 1 })
    await second.topUp(5n)
    expect(market.sent.at(-1)).toMatchObject({ fn: 'top_up', args: [second.key.publicKey(), 1, 5n] })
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
  const key = Keypair.random()
  const market = StrKey.encodeContract(Buffer.alloc(32, 7))
  const said = (status: number) => async () => Response.json(status === 200 ? { hash: 'theirs' } : { error: `the operator says ${status}` }, { status })
  /**
   * What comes of a call, given what the operator answers, whether it has sent
   * the call, and what becomes of it when the account sends it itself.
   */
  async function outcome(operator: () => Promise<Response>, hasSent: boolean, own: () => Promise<{ hash: string }>) {
    vi.useFakeTimers()
    const signed = await signCallUntried({ getLatestLedger: async () => ({ sequence: 100 }) } as unknown as rpc.Server, key, market, { fn: 'deliver', args: [] })
    const { credentials } = xdr.SorobanAuthorizationEntry.fromXdr(signed.auth[0], 'base64')
    if (credentials.type !== 'sorobanCredentialsAddress') throw new Error('not signed by an account')
    // What the network keeps of a signature that has counted.
    const { address: contract, nonce } = credentials.address
    const mark = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })), durability: xdr.ContractDataDurability.temporary })).toXdr('base64')
    const server = { getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({ entries: keys.filter((k) => hasSent && k.toXdr('base64') === mark) }) } as unknown as rpc.Server

    vi.spyOn(SponsoredCaller.prototype, 'call').mockImplementation(function (this: SponsoredCaller) {
      return (this as unknown as { pass: (c: SignedCall, s: rpc.Server, id: string) => Promise<{ hash: string }> }).pass(signed, server, market)
    })
    const sendSigned = vi.spyOn(KeyCaller.prototype, 'sendSigned').mockImplementation(own)
    const anotherCall = vi.spyOn(KeyCaller.prototype, 'call')
    try {
      const result = sponsoredBy('https://operator.example', key, operator as typeof fetch).call(server, market, { fn: 'deliver', args: [] }).then((r) => r.hash, (e: Error) => e.message)
      await vi.advanceTimersByTimeAsync(30_000)
      const what = await result
      // What the account sends is the very call that it had signed for the operator. A signature counts once, so it cannot happen twice.
      expect(anotherCall).not.toHaveBeenCalled()
      for (const [, , call] of sendSigned.mock.calls) expect(call).toBe(signed)
      return { said: what, own: sendSigned.mock.calls.length }
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  }
  const own = async () => ({ hash: 'own' })
  const poor = async () => Promise.reject(new Error('there is no such account'))

  it('are sent by the account itself whenever the operator does not send them, and only then', async () => {
    expect(await outcome(said(200), true, own)).toEqual({ said: 'theirs', own: 0 })
    for (const status of [400, 404, 409, 429, 500, 502, 503, 504]) expect(await outcome(said(status), false, own), String(status)).toEqual({ said: 'own', own: 1 })
    const down = async () => Promise.reject(new TypeError('fetch failed'))
    expect(await outcome(down, false, own)).toEqual({ said: 'own', own: 1 })
    // Without money of its own there is nothing else to try, and what the operator said is what there is to know.
    expect((await outcome(said(503), false, poor)).said).toBe('the operator says 503')
    expect((await outcome(down, false, poor)).said).toBe('fetch failed')
  })

  it('go by the network, and not by the operator saying that it has sent them', async () => {
    expect(await outcome(said(200), false, own)).toEqual({ said: 'own', own: 1 })
    expect((await outcome(said(200), false, poor)).said).toContain('the network does not show it')
  })

  it('happen once, also if the operator sent one after it said that it would not', async () => {
    const used = async () => Promise.reject(new Error('HostError: Error(Auth, ExistingValue)'))
    expect((await outcome(said(503), false, used)).said).toContain('sent this after all')
    // It had said so, and the network was only slow to show it.
    expect((await outcome(said(200), false, used)).said).toBe('theirs')
  })

  it('say what the market has against them, and not what the operator says that it has', async () => {
    const no = async () => Promise.reject(new TxRejectedError('the call was refused before it was sent: HostError: Error(Contract, #135)'))
    expect((await outcome(said(409), false, no)).said).toContain('#135')
  })
})
