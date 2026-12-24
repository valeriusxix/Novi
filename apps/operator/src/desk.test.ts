import { Account, Address, Keypair, nativeToScVal, Operation, SorobanDataBuilder, TransactionBuilder, xdr, type rpc, type Transaction } from '@stellar/stellar-sdk'
import type { PaymentPayload } from '@x402/core/types'
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { calls, sendSignedCall, signCallUntried, signerOfCall, TESTNET, XLM_SAC_TESTNET, type Call, type SignedCall } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { HostClient, MarketClient } from '@market/sdk'
import { Desk, type DeskOptions } from './desk.ts'
import { operatorHttp, type OperatorHttpOptions } from './http.ts'
import { Sponsors, sponsorsOf } from './sponsor.ts'
import { Till } from './till.ts'

vi.setConfig({ testTimeout: 20_000 }) // each transaction is waited for

let market: FakeMarket
let url: string
let stop: () => void
/** What the RPC answers when a call is tried out, if not that it works. */
let refuses: string | undefined
/** The transactions that were sent: the call, and whose signatures are in it. */
let sent: { fn: string; signers: (string | undefined)[]; payer: string }[]

/** An RPC that hands every call it is sent to the market in memory. */
function fakeRpc(): rpc.Server {
  const results = new Map<string, unknown>()
  const callOf = (tx: Transaction) => {
    const op = tx.operations[0]
    if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') throw new Error('not a call')
    return { fn: op.func.invokeContract.functionName.toString(), args: op.func.invokeContract.args, auth: op.auth ?? [] }
  }
  return {
    getLatestLedger: async () => ({ sequence: 100 }),
    getAccount: async (id: string) => new Account(id, '1'),
    simulateTransaction: async () => ({ id: '1', latestLedger: 200, events: [], _parsed: true, minResourceFee: '1000', transactionData: new SorobanDataBuilder(), ...(refuses ? { error: refuses } : { result: { auth: [], retval: xdr.ScVal.scvVoid() } }) }),
    sendTransaction: async (tx: Transaction) => {
      const { fn, args, auth } = callOf(tx)
      sent.push({ fn, payer: tx.source, signers: auth.map((e) => signerOfCall({ fn, args: [], auth: [e.toXdr('base64')] })) })
      const hash = Buffer.from(tx.hash()).toString('hex')
      results.set(hash, (await market.send({ address: tx.source }, { fn, args })).returnValue)
      return { status: 'PENDING', hash }
    },
    getTransaction: async (hash: string) => ({ status: 'SUCCESS', ledger: 101, oldestLedgerCloseTime: '0', latestLedgerCloseTime: '0', returnValue: results.get(hash) === undefined ? undefined : xdr.ScVal.scvU32(Number(results.get(hash))) }),
  } as unknown as rpc.Server
}

const sponsors = sponsorsOf(Keypair.random(), 3)

async function open(over: { http?: Partial<OperatorHttpOptions>; desk?: Partial<DeskOptions> } = {}): Promise<void> {
  const contract = Object.assign(market.contract, { server: fakeRpc() })
  const till = new Till(contract, sponsors)
  // What x402's own library does with the network is not tested here. It says who signed the payment.
  const { scheme } = till as unknown as { scheme: { verify: unknown } }
  scheme.verify = async (p: PaymentPayload) => ({ isValid: p.accepted.amount !== '0', payer: p.accepted.payTo, invalidReason: 'too little' })
  const desk = new Desk({ market: contract, operator: market.operator.publicKey(), sponsors: new Sponsors({ accounts: sponsors, feesPerDay: 1e12 }), till, ...over.desk })
  const http = operatorHttp({ desk, info: () => ({ market: market.id }), cors: true, requestsPerSecond: 50, callsPerMinute: 20, log: () => undefined, ...over.http })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(http.address() as { port: number }).port}`
  stop = () => http.close()
}

beforeEach(async () => {
  market = new FakeMarket()
  refuses = undefined
  sent = []
  await open()
})
afterEach(() => stop())

const sign = (key: Keypair, call: Call, contract = market.id) => signCallUntried(market.contract.server, key, contract, call)
const send = (path: string, body: unknown, payment?: unknown, headers: Record<string, string> = {}) =>
  fetch(url + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers, ...(payment !== undefined && { 'payment-signature': encodePaymentSignatureHeader(payment as PaymentPayload) }) } })

/** An x402 payment into the market, as the client library makes it: somebody's signature under a transfer. */
async function payment(from: Keypair, amount: bigint) {
  const args = [new Address(from.publicKey()).toScVal(), new Address(market.id).toScVal(), nativeToScVal(amount, { type: 'i128' })]
  const { auth } = await sign(from, { fn: 'transfer', args }, XLM_SAC_TESTNET)
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({ contractAddress: new Address(XLM_SAC_TESTNET).toScAddress(), functionName: 'transfer', args }))
  const transaction = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), { fee: '100', networkPassphrase: TESTNET.passphrase })
    .addOperation(Operation.invokeHostFunction({ func, auth: auth.map((e) => xdr.SorobanAuthorizationEntry.fromXdr(e, 'base64')) }))
    .setTimeout(60)
    .build()
    .toXdr()
  return { x402Version: 2, accepted: { scheme: 'exact', amount: String(amount), payTo: from.publicKey() }, payload: { transaction } }
}

async function posting(key = Keypair.random()): Promise<{ key: Keypair; call: SignedCall }> {
  const client = new MarketClient({ market: market.contract, key, beacon: market.beacon.info() })
  const { terms, budgetBox, sealedJob } = await client.prepare({ work: { kind: 'primes', n: 100 }, budget: 100n, lock: 200n })
  return { key, call: await sign(key, calls.postPaid(key.publicKey(), terms, budgetBox, sealedJob)) }
}

describe('posting a job over x402', () => {
  it('names the price, then sends the job and its payment in one transaction', async () => {
    const { key, call } = await posting()
    const asked = await send('/x402/jobs', call)
    expect(asked.status).toBe(402)
    expect(decodePaymentRequiredHeader(asked.headers.get('payment-required')!)).toMatchObject({ x402Version: 2, accepts: [{ amount: '200', payTo: market.id, asset: XLM_SAC_TESTNET }] })
    expect(sent).toEqual([])

    const done = await send('/x402/jobs', call, await payment(key, 200n))
    const body = (await done.json()) as { hash: string }
    expect([done.status, body]).toEqual([200, { returnValue: 0, hash: expect.any(String), ledger: 101 }])
    expect(decodePaymentResponseHeader(done.headers.get('payment-response')!)).toMatchObject({ success: true, transaction: body.hash, payer: key.publicKey() })
    // Both signatures are the client's: one for the job, one for the money. Nobody else has a say in either.
    expect(sent).toEqual([{ fn: 'post_paid', signers: [key.publicKey(), key.publicKey()], payer: expect.any(String) }])
    expect(sponsors.map((k) => k.publicKey())).toContain(sent[0].payer)
    expect((await market.job(0)).client).toBe(key.publicKey())
  })

  it('does a paid request once, however often it comes', async () => {
    const { key, call } = await posting()
    const paid = await payment(key, 200n)
    const answers = await Promise.all([1, 2, 3].map(() => send('/x402/jobs', call, paid).then((r) => r.json())))
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1)
    expect(sent).toHaveLength(1)
  })

  it('takes no money for a job that the market refuses, whatever the reason', async () => {
    const { key, call } = await posting()
    refuses = 'HostError: Error(Contract, #121)'
    const res = await send('/x402/jobs', call, await payment(key, 200n))
    expect([res.status, await res.json()]).toEqual([409, { error: expect.stringContaining('the terms do not add up') }])
    refuses = 'HostError: Error(Contract, #10)' // of the token: the client has not enough money
    expect((await send('/x402/jobs', call, await payment(key, 200n))).status).toBe(409)
    expect(sent).toEqual([])
  })

  it('takes no payment from somebody else, and none that is not what was asked for', async () => {
    const { key, call } = await posting()
    const res = await send('/x402/jobs', call, await payment(Keypair.random(), 200n))
    expect([res.status, await res.json()]).toEqual([402, { error: expect.stringContaining('from the account that signed the call') }])
    expect((await send('/x402/jobs', call, await payment(key, 0n))).status).toBe(402)
    // And no job in the name of somebody who did not sign it.
    const other = await posting()
    expect((await send('/x402/jobs', { ...call, auth: other.call.auth }, await payment(other.key, 200n))).status).toBe(400)
    expect(sent).toEqual([])
  })

  it('refuses a request that is not one', async () => {
    const { call } = await posting()
    for (const body of [{ ...call, fn: 'post' }, { ...call, args: call.args.slice(1) }, { ...call, args: ['AAAA'] }, { ...call, auth: [] }, { ...call, auth: ['AAAA'] }, { ...call, args: [call.args[0], call.args[0], ...call.args.slice(2)] }, {}, 'not json']) {
      expect((await send('/x402/jobs', body)).status, JSON.stringify(body)).toBe(400)
    }
    expect((await send('/x402/jobs', call, undefined, { 'payment-signature': 'nonsense' })).status).toBe(400)
  })
})

describe('bidding over x402', () => {
  it('asks for what the host says is missing of its deposit, and sends the bid with it', async () => {
    const { key, call } = await posting()
    await send('/x402/jobs', call, await payment(key, 200n))
    const host = new HostClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    await host.register('A host', 'A machine')
    const sealed = await host.seal(await market.job(0), { price: 5n, time: 5 })
    const bid = await sign(host.key, calls.bidPaid(0, 0, sealed, true, 15n))
    const asked = await send('/x402/jobs/0/bids', bid)
    expect(decodePaymentRequiredHeader(asked.headers.get('payment-required')!).accepts[0].amount).toBe('15')

    expect((await send('/x402/jobs/1/bids', bid)).status).toBe(400) // signed for another job
    expect((await send('/x402/jobs/0/bids', { ...bid, fn: 'withdraw' })).status).toBe(400)
    expect((await send('/x402/jobs/0/bids', await sign(Keypair.random(), calls.bidPaid(0, 0, sealed, true, 15n)))).status).toBe(400) // for somebody else's host
    sent = []
    expect((await send('/x402/jobs/0/bids', bid, await payment(host.key, 15n))).status).toBe(200)
    expect(sent).toMatchObject([{ fn: 'bid_paid', signers: [host.key.publicKey(), host.key.publicKey()] }])
    market.set(0, 'paid')
    expect(await (await send('/x402/jobs/0/bids', bid, await payment(host.key, 14n))).json()).toEqual({ error: 'bidding for this job is over' })
  })
})

describe('calls that are sent for others', () => {
  const approve = (key: Keypair) => sign(key, calls.approve(0, 5))

  it('are only the ones that need their own signature', async () => {
    const { auth } = await approve(Keypair.random())
    for (const fn of ['set_people', 'set_admin', 'accept_admin', 'dismiss_judge', 'award', 'post_paid', 'bid_paid', 'refund_paid', 'judge', 'answer_claim', 'transfer']) expect((await send('/calls', { fn, args: [], auth })).status, fn).toBe(400)
  })

  it('never count the sender’s own signature, or the operator’s, for the call', async () => {
    const payer = Keypair.random()
    const server = {} as rpc.Server // never reached
    await expect(sendSignedCall(server, payer, market.id, { fn: 'post', args: [], auth: [] })).rejects.toThrow(/must be signed by the account/)
    for (const ours of [market.operator, sponsors[0]]) expect((await send('/calls', await approve(ours))).status).toBe(409)
    expect(sent).toEqual([])
  })

  it('are limited for each account, from however many addresses they come', async () => {
    stop()
    await open({ http: { clientIpHeader: 'x-real-ip' }, desk: { callsPerAccount: 3 } })
    refuses = 'HostError: Error(Contract, #130)' // so that nothing has to be sent
    const [one, two] = [Keypair.random(), Keypair.random()]
    const from = async (n: number, key: Keypair) => (await send('/calls', await approve(key), undefined, { 'x-real-ip': `203.0.113.${n}` })).status
    expect([await from(1, one), await from(2, one), await from(3, one), await from(4, one)]).toEqual([409, 409, 409, 429])
    expect(await from(5, two)).toBe(409)
  })

  /** What a stranger gets for these calls, and then the account itself for one that it signed. */
  async function afterThat(tries: SignedCall[], key: Keypair) {
    const strangers: number[] = []
    for (const call of tries) strangers.push((await send('/calls', call)).status)
    return { strangers, itself: (await send('/calls', await approve(key))).status }
  }

  it('do not count against an account that did not sign them', async () => {
    stop()
    await open({ desk: { callsPerAccount: 1 } })
    await posting().then(async ({ key, call }) => send('/x402/jobs', call, await payment(key, 200n)))
    const [victim, stranger] = [Keypair.random(), Keypair.random()]
    const real = await approve(victim)
    /** The same call, with something else in its signature. */
    const changed = (change: (c: xdr.SorobanAddressCredentials) => Partial<Pick<xdr.SorobanAddressCredentials, 'address' | 'signature' | 'nonce' | 'signatureExpirationLedger'>>, from = real): SignedCall => {
      const { credentials, rootInvocation } = xdr.SorobanAuthorizationEntry.fromXdr(from.auth[0], 'base64')
      if (credentials.type !== 'sorobanCredentialsAddress') throw new Error('not what was signed')
      const c = credentials.address
      const { address, nonce, signatureExpirationLedger, signature } = { address: c.address, nonce: c.nonce, signatureExpirationLedger: c.signatureExpirationLedger, signature: c.signature, ...change(c) }
      const entry = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({ address, nonce, signatureExpirationLedger, signature })), rootInvocation })
      return { ...from, auth: [entry.toXdr('base64')] }
    }
    const name = new Address(victim.publicKey()).toScAddress()
    const forged = [
      changed(() => ({ signature: xdr.ScVal.scvVoid() })), // no signature at all
      changed(() => ({ address: name }), await approve(stranger)), // the stranger's own, with the name of the account
      changed(() => ({ nonce: 1n })), // used once more
      changed(() => ({ signatureExpirationLedger: 1e9 })), // or for longer
      { ...real, args: calls.approve(0, 1).args.map((a) => a.toXdr('base64')) }, // under something else
      { ...real, fn: 'cancel' },
      await sign(victim, calls.approve(0, 5), XLM_SAC_TESTNET), // for another contract
    ]
    expect(await afterThat(forged, victim)).toEqual({ strangers: forged.map(() => 400), itself: 200 })
    expect(sent.map((s) => s.fn)).toEqual(['post_paid', 'approve'])
  })

  it('count once, although anybody can read the signature on chain and send it again', async () => {
    stop()
    await open({ desk: { callsPerAccount: 2 } })
    await posting().then(async ({ key, call }) => send('/x402/jobs', call, await payment(key, 200n)))
    const key = Keypair.random()
    const real = await approve(key)
    expect(await afterThat([real, real, real, real], key)).toEqual({ strangers: [200, 200, 200, 200], itself: 200 })
    expect(sent.map((s) => s.fn)).toEqual(['post_paid', 'approve', 'approve']) // one of the four, and its own
    // The ones from long ago, of which the operator knows nothing any more.
    const other = Keypair.random()
    const old = await Promise.all([1, 2, 3].map(() => approve(other)))
    Object.assign(market.contract.server, { getLatestLedger: async () => ({ sequence: 100_000 }) })
    expect(await afterThat(old, other)).toEqual({ strangers: [409, 409, 409], itself: 200 })
  })
})

describe('the front door', () => {
  it('answers browsers, keeps internals to itself, and slows down whoever asks too much', async () => {
    const res = await fetch(`${url}/info`)
    expect([res.status, await res.json(), res.headers.get('access-control-allow-origin')]).toEqual([200, { market: market.id }, '*'])
    expect((await fetch(`${url}/x402/jobs`, { method: 'OPTIONS' })).status).toBe(204)
    expect((await fetch(`${url}/x402/jobs`)).status).toBe(404)

    const { call } = await posting()
    market.config = async () => Promise.reject(new Error('secret path /srv/keys'))
    const failed = await send('/x402/jobs', call)
    expect([failed.status, await failed.text()]).toEqual([500, '{"error":"internal error"}'])

    const many = await Promise.all(Array.from({ length: 30 }, () => send('/calls', {})))
    expect(many.filter((r) => r.status === 429).length).toBeGreaterThan(5)
  })

  it('keeps its limits when the proxy does not say who is asking', async () => {
    stop()
    await open({ http: { clientIpHeader: 'x-real-ip', callsPerMinute: 5 } })
    const many = await Promise.all(Array.from({ length: 12 }, () => send('/calls', {})))
    expect(many.filter((r) => r.status === 429)).toHaveLength(7)
    expect((await send('/calls', {}, undefined, { 'x-real-ip': '203.0.113.9' })).status).toBe(400) // whoever is known has an allowance of their own
  })

  it('says at once when there is no room, and lets the same request in later', async () => {
    stop()
    let full = true
    const inner = new Sponsors({ accounts: sponsors, feesPerDay: 1e12 })
    const send503: DeskOptions['sponsors'] = { addresses: inner.addresses, send: (urgent, work) => (full ? new Sponsors({ accounts: sponsors, feesPerDay: 0 }).send(urgent, work) : inner.send(urgent, work)) }
    await open({ desk: { sponsors: send503 } })
    const { key, call } = await posting()
    const paid = await payment(key, 200n)
    expect((await send('/x402/jobs', call, paid)).status).toBe(503)
    full = false
    expect((await send('/x402/jobs', call, paid)).status).toBe(200)
  })
})
