import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Keypair, nativeToScVal, type rpc } from '@stellar/stellar-sdk'
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { calls, KeyCaller, sendSignedCall, type Call, type Terms } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { HostClient, MarketClient } from '@market/sdk'
import { Desk } from './desk.ts'
import { operatorHttp } from './http.ts'
import { Journal } from './journal.ts'
import type { Till } from './till.ts'
import { RequestError } from './util.ts'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

/** A till that takes any payment, and says what it did. */
class FakeTill implements Pick<Till, 'price' | 'take'> {
  log: string[] = []
  spend = (call: Call) => market.send(new KeyCaller(market.operator), call)
  async price(amount: bigint): Promise<PaymentRequirements> {
    return { scheme: 'exact', network: 'stellar:testnet', asset: 'token', amount: String(amount), payTo: 'market', maxTimeoutSeconds: 120, extra: {} }
  }
  async take<T>(_p: PaymentPayload, price: PaymentRequirements, use: (spend: FakeTill['spend']) => Promise<T>) {
    this.log.push(`took ${price.amount}`)
    const result = await use(this.spend).catch((e: unknown) => {
      this.log.push('gave it back')
      throw e
    })
    return { result, receipt: { success: true, transaction: 'paid', network: 'stellar:testnet' as const, payer: 'payer' } }
  }
}

let market: FakeMarket
let till: FakeTill
let url: string
let stop: () => void
/** What the RPC answers when a call is tried out. */
let trial: { error?: string }

beforeEach(async () => {
  market = new FakeMarket()
  till = new FakeTill()
  trial = {}
  const server = { simulateTransaction: async () => ({ id: '1', latestLedger: 1, events: [], ...(trial.error ? { error: trial.error } : { result: { auth: [], retval: nativeToScVal(0, { type: 'u32' }) }, transactionData: {} }) }) }
  const contract = Object.assign(market.contract, { server: server as unknown as rpc.Server })
  const [operator, sponsor] = [new KeyCaller(market.operator), new KeyCaller(Keypair.random())]
  const desk = new Desk({ market: contract, operator, sponsor, till: till as unknown as Till })
  const http = operatorHttp({ desk, info: () => ({ market: market.id }), cors: true, requestsPerSecond: 50, callsPerMinute: 20, log: () => undefined })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(http.address() as { port: number }).port}`
  stop = () => http.close()
})
afterEach(() => stop())

const send = (path: string, body: unknown, payment?: unknown) =>
  fetch(url + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...(payment !== undefined && { 'payment-signature': encodePaymentSignatureHeader(payment as PaymentPayload) }) } })
const payment = (n = 1) => ({ x402Version: 2, accepted: { scheme: 'exact' }, payload: { transaction: `signed ${n}` } })

async function posting(over: Partial<Record<keyof Terms, unknown>> = {}) {
  const client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
  const { terms: t, budgetBox, sealedJob } = await client.prepare({ work: { kind: 'primes', n: 100 }, budget: 100n, lock: 200n })
  const terms = { ...t, details: hex(t.details), replyKey: hex(t.replyKey), budget: hex(t.budget), lock: String(t.lock), ...over }
  return { client: client.key.publicKey(), terms, budgetBox: hex(budgetBox), sealedJob: hex(sealedJob) }
}

describe('posting a job over x402', () => {
  it('names the price, then takes it and posts the job', async () => {
    const body = await posting()
    const asked = await send('/x402/jobs', body)
    expect(asked.status).toBe(402)
    expect(decodePaymentRequiredHeader(asked.headers.get('payment-required')!)).toMatchObject({ x402Version: 2, accepts: [{ amount: '200', payTo: 'market' }] })
    expect(market.sent).toEqual([])

    const done = await send('/x402/jobs', body, payment())
    expect([done.status, await done.json()]).toEqual([200, { job: 0, hash: 'tx1' }])
    expect(done.headers.get('payment-response')).toBeTruthy()
    expect(market.sent).toHaveLength(1)
    expect(market.sent[0]).toMatchObject({ fn: 'post_paid', by: market.operator.publicKey() })
    expect(market.sent[0].args.slice(0, 2)).toMatchObject([body.client, { kind: 'primes', lock: 200n }])
    expect((await market.job(0)).client).toBe(body.client)
  })

  it('does a paid request once, however often it comes', async () => {
    const body = await posting()
    const answers = await Promise.all([1, 2, 3].map(() => send('/x402/jobs', body, payment()).then((r) => r.json())))
    expect(answers).toEqual([1, 2, 3].map(() => ({ job: 0, hash: 'tx1' })))
    expect(till.log).toEqual(['took 200'])
    await send('/x402/jobs', body, payment(2))
    expect(till.log).toHaveLength(2)
  })

  it('refuses what the market would refuse before it takes any money', async () => {
    trial.error = 'HostError: Error(Contract, #121)'
    const res = await send('/x402/jobs', await posting(), payment())
    expect([res.status, await res.json()]).toEqual([400, { error: expect.stringContaining('the terms do not add up') }])
    expect(till.log).toEqual([])
    // That the client itself could not pay for it is no reason: whoever sends the payment does.
    trial.error = 'HostError: Error(Contract, #10)'
    expect((await send('/x402/jobs', await posting(), payment())).status).toBe(200)
  })

  it('sends the money back when the market refuses all the same', async () => {
    market.failNext = new Error('HostError: Error(Contract, #121)')
    expect((await send('/x402/jobs', await posting(), payment())).status).toBe(409)
    expect(till.log).toEqual(['took 200', 'gave it back'])
  })

  it('refuses a request that is not one', async () => {
    const bad = [await posting({ lock: '-1' }), await posting({ lock: 200 }), await posting({ details: 'ab' }), await posting({ maxTime: 1.5 }), await posting({ kind: 'a b' }), await posting({ weights: null }), { ...(await posting()), client: 'me' }, { ...(await posting()), budgetBox: 'xyz' }, {}]
    for (const body of bad) expect((await send('/x402/jobs', body, payment())).status).toBe(400)
    expect((await send('/x402/jobs', 'not json')).status).toBe(400)
    const res = await fetch(`${url}/x402/jobs`, { method: 'POST', body: JSON.stringify(await posting()), headers: { 'payment-signature': 'nonsense' } })
    expect(res.status).toBe(400)
    expect(till.log).toEqual([])
  })
})

describe('bidding over x402', () => {
  it('asks for the deposit, or for what is missing of it', async () => {
    await send('/x402/jobs', await posting(), payment())
    const host = new HostClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    await host.register('A host', 'A machine')
    const { fn, args } = calls.bid(0, 0, await host.seal(await market.job(0), { price: 5n, time: 5 }), true)
    const bid = { fn, args: args.map((a) => a.toXdr('base64')), auth: ['AAAA'] }
    const price = async () => decodePaymentRequiredHeader((await send('/x402/jobs/0/bids', bid)).headers.get('payment-required')!).accepts[0].amount
    expect(await price()).toBe('20')
    const real = market.host.bind(market)
    market.host = async (n) => ({ ...(await real(n)), balance: 15n })
    expect(await price()).toBe('5')

    expect((await send('/x402/jobs/1/bids', bid)).status).toBe(400) // signed for another job
    expect((await send('/x402/jobs/0/bids', { ...bid, fn: 'withdraw' })).status).toBe(400)
    market.set(0, 'paid')
    expect(await (await send('/x402/jobs/0/bids', bid, payment())).json()).toEqual({ error: 'bidding for this job is over' })
    expect(till.log).toEqual(['took 200'])
  })
})

describe('calls that are sent for others', () => {
  it('are only the ones that need their own signature', async () => {
    for (const fn of ['set_people', 'award', 'post_paid', 'refund_paid', 'judge', 'transfer']) expect((await send('/calls', { fn, args: [], auth: ['AAAA'] })).status, fn).toBe(400)
  })

  it('never count the sender’s own signature for the call', async () => {
    const payer = Keypair.random()
    const server = {} as rpc.Server // never reached
    await expect(sendSignedCall(server, payer, market.id, { fn: 'post', args: [], auth: [] })).rejects.toThrow(/must be signed by the account/)
  })
})

describe('the front door', () => {
  it('answers browsers, keeps internals to itself, and slows down whoever asks too much', async () => {
    const res = await fetch(`${url}/info`)
    expect([res.status, await res.json(), res.headers.get('access-control-allow-origin')]).toEqual([200, { market: market.id }, '*'])
    expect((await fetch(`${url}/x402/jobs`, { method: 'OPTIONS' })).status).toBe(204)
    expect((await fetch(`${url}/x402/jobs`)).status).toBe(404)

    market.failNext = new Error('secret path /srv/keys')
    const failed = await send('/x402/jobs', await posting(), payment())
    expect([failed.status, await failed.text()]).toEqual([500, '{"error":"internal error"}'])

    const many = await Promise.all(Array.from({ length: 30 }, () => send('/calls', {})))
    expect(many.filter((r) => r.status === 429).length).toBeGreaterThan(5)
  })
})

describe('the journal of payments', () => {
  it('remembers what is under way over a restart, and nothing else', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'journal-')), 'sub', 'payments.json')
    const journal = new Journal(file)
    const taking = (hash: string) => ({ payer: 'G', amount: '5', tx: { hash, maxTime: 1 } })
    journal.add(taking('a'))
    journal.add(taking('b'))
    journal.done('a')
    expect(new Journal(file).all).toEqual([taking('b')])
    new Journal(file).done('b')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
    writeFileSync(file, 'half a fi')
    expect(() => new Journal(file)).toThrow() // rather than forget somebody's money without a word
  })
})

it('an error for a client carries its status', () => expect(new RequestError(409, 'no')).toMatchObject({ status: 409, message: 'no' }))
