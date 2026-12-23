import { createHash } from 'node:crypto'
import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types'
import { scValToNative, StrKey, xdr } from '@stellar/stellar-sdk'
import { calls, isOver, refusal, sendSignedCall, simulateCall, TxRejectedError, type Caller, type KeyCaller, type MarketContract, type SentTx, type SignedCall, type Terms } from '@market/core'
import type { Till } from './till.ts'
import { RequestError } from './util.ts'

/** Calls that an account may have sent for it. Each is only good with that account's own signature. */
const SPONSORED = new Set(['register', 'top_up', 'withdraw', 'post', 'bid', 'cancel', 'deliver', 'hand_back', 'approve', 'reject'])
/** The most one such call may cost in fees, in stroops. */
const MAX_FEE = 20_000_000
/** Seconds before the end of bidding after which a deposit would arrive too late. */
const PAID_BID_TAKES = 15
const REMEMBER_MS = 10 * 60_000

export interface DeskOptions {
  market: MarketContract
  operator: Caller
  /** Pays the fees for other people's calls. */
  sponsor: KeyCaller
  till: Till
}

export type PaidAnswer = { price: PaymentRequirements; about: string } | { body: Record<string, unknown>; receipt?: SettleResponse }

/** Does what comes in over HTTP. */
export class Desk {
  /** Answers to paid requests, so that one that is repeated (because the answer got lost) is not done twice. */
  private answered = new Map<string, Promise<PaidAnswer>>()

  constructor(private readonly opts: DeskOptions) {}

  /** Send a call for the account that signed it, and pay the fee. */
  async call(call: SignedCall): Promise<SentTx> {
    if (!SPONSORED.has(call.fn)) throw new RequestError(400, `"${call.fn}" is not a call that is sent for others`)
    return this.sendSigned(call)
  }

  private async sendSigned(call: SignedCall): Promise<SentTx> {
    const { market, sponsor, operator } = this.opts
    try {
      return await sponsor.inTurn(() => sendSignedCall(market.server, sponsor.key, market.id, call, { ours: [operator.address], maxFee: MAX_FEE }))
    } catch (e) {
      const why = refusal(e)
      if (why) throw new RequestError(409, `the market refused: ${why}`)
      if (e instanceof TxRejectedError) throw new RequestError(409, plain(e.message))
      throw e
    }
  }

  /** `POST /x402/jobs`: put up a job, with the money that comes with the request. */
  post(data: Record<string, unknown>, payment?: { payload: PaymentPayload; id: string }): Promise<PaidAnswer> {
    return this.once(payment?.id, async () => {
      const { market, till } = this.opts
      const { client, terms, budgetBox, sealedJob } = readPosting(data)
      const price = await till.price(terms.lock)
      // Whatever the market would refuse is refused here, before anything is paid. That the client may not have the money itself is fine.
      const { fn, args } = calls.post(client, terms, budgetBox, sealedJob)
      await simulateCall(market.server, client, market.id, fn, args).catch((e) => {
        const why = refusal(e)
        if (why) throw new RequestError(400, `the market would refuse this job: ${why}`)
      })
      if (!payment) return { price, about: 'Puts up the job. The money goes into escrow in the market contract.' }
      const { result, receipt } = await till.take(payment.payload, price, (spend) => refusable(() => spend(calls.postPaid(client, terms, budgetBox, sealedJob))))
      return { body: { job: Number(result.returnValue), hash: result.hash, ledger: result.ledger }, receipt }
    })
  }

  /** `POST /x402/jobs/:id/bids`: bid for a job, with the deposit that comes with the request. */
  bid(jobId: number, data: Record<string, unknown>, payment?: { payload: PaymentPayload; id: string }): Promise<PaidAnswer> {
    return this.once(payment?.id, async () => {
      const { market, till } = this.opts
      const call = readCall(data)
      const [bidFor, hostId] = readBid(call)
      if (bidFor !== jobId) throw new RequestError(400, 'the signed bid is for another job')
      const job = await market.job(jobId).catch(orRefuse(404))
      const host = await market.host(hostId).catch(orRefuse(404))
      const left = job.terms.closesAt - Date.now() / 1000
      if (isOver(job.state) || left <= 0) throw new RequestError(409, 'bidding for this job is over')
      const missing = job.deposit - host.balance
      if (missing > 0n) {
        if (left < PAID_BID_TAKES) throw new RequestError(409, 'bidding ends too soon for a deposit to arrive')
        const why = job.bids.some((b) => b.hostId === hostId) ? 'this host has bid for this job already' : host.suspendedUntil > Date.now() / 1000 ? 'this host is suspended' : undefined
        if (why) throw new RequestError(409, why)
        const price = await till.price(missing)
        if (!payment) return { price, about: `Bids for job ${jobId}. The money is the deposit, and stays the host's own in the market.` }
        const { receipt } = await till.take(payment.payload, price, (spend) => refusable(() => spend(calls.topUpPaid(hostId, missing))))
        // From here on the money is the host's, whatever becomes of the bid.
        const { hash, ledger } = await this.sendSigned(call)
        return { body: { hash, ledger }, receipt }
      }
      const { hash, ledger } = await this.sendSigned(call)
      return { body: { hash, ledger } }
    })
  }

  /** Do a paid request once, however often it comes. Requests without a payment are only questions. */
  private once(id: string | undefined, work: () => Promise<PaidAnswer>): Promise<PaidAnswer> {
    if (!id) return work()
    const before = this.answered.get(id)
    if (before) return before
    const answer = work()
    this.answered.set(id, answer)
    answer.catch(() => undefined).finally(() => setTimeout(() => this.answered.delete(id), REMEMBER_MS).unref())
    return answer
  }
}

export const requestId = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** The first line of what the RPC says, which has the reason. The rest is a log. */
const plain = (message: string) => message.split('\n')[0].slice(0, 300)

const orRefuse = (status: number) => (e: unknown): never => {
  const why = refusal(e)
  throw why ? new RequestError(status, why) : e
}

async function refusable<T>(work: () => Promise<T>): Promise<T> {
  return work().catch(orRefuse(409))
}

// ── Reading requests ─────────────────────────────────────────────────────────

const bad = (what: string) => new RequestError(400, `${what} is missing or is not what it should be`)

function hexIn(v: Record<string, unknown>, name: string, bytes?: number): Uint8Array {
  const text = v[name]
  if (typeof text !== 'string' || !/^([0-9a-f]{2})*$/i.test(text) || (bytes !== undefined && text.length !== 2 * bytes)) throw bad(`${name} (hex)`)
  return new Uint8Array(Buffer.from(text, 'hex'))
}

function intIn(v: Record<string, unknown>, name: string, max = 0xffff_ffff): number {
  const n = v[name]
  if (!Number.isInteger(n) || (n as number) < 0 || (n as number) > max) throw bad(`${name} (a whole number)`)
  return n as number
}

function readPosting(v: Record<string, unknown>): { client: string; terms: Terms; budgetBox: Uint8Array; sealedJob: Uint8Array } {
  const { client } = v
  if (typeof client !== 'string' || !StrKey.isValidEd25519PublicKey(client)) throw bad('client (an account)')
  if (!v.terms || typeof v.terms !== 'object') throw bad('terms')
  const t = v.terms as Record<string, unknown>
  if (typeof t.kind !== 'string' || !/^\w{1,32}$/.test(t.kind)) throw bad('terms.kind')
  if (typeof t.summary !== 'string') throw bad('terms.summary')
  if (typeof t.lock !== 'string' || !/^\d{1,19}$/.test(t.lock)) throw bad('terms.lock (stroops, as text)')
  if (!t.weights || typeof t.weights !== 'object') throw bad('terms.weights')
  if (typeof t.fallback !== 'boolean') throw bad('terms.fallback')
  const w = t.weights as Record<string, unknown>
  return {
    client,
    budgetBox: hexIn(v, 'budgetBox'),
    sealedJob: hexIn(v, 'sealedJob'),
    terms: {
      kind: t.kind,
      summary: t.summary,
      details: hexIn(t, 'details', 32),
      replyKey: hexIn(t, 'replyKey', 32),
      lock: BigInt(t.lock),
      budget: hexIn(t, 'budget', 32),
      weights: { price: intIn(w, 'price'), rating: intIn(w, 'rating'), time: intIn(w, 'time') },
      closesAt: intIn(t, 'closesAt', Number.MAX_SAFE_INTEGER),
      maxTime: intIn(t, 'maxTime'),
      reviewTime: intIn(t, 'reviewTime'),
      fallback: t.fallback,
    },
  }
}

export function readCall(v: Record<string, unknown>): SignedCall {
  const texts = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 10 && x.every((s) => typeof s === 'string' && /^[A-Za-z0-9+/=]+$/.test(s))
  if (typeof v.fn !== 'string') throw bad('fn')
  if (!texts(v.args)) throw bad('args (base64)')
  if (!texts(v.auth)) throw bad('auth (base64)')
  return { fn: v.fn, args: v.args, auth: v.auth }
}

/** The job and the host of a signed bid. */
function readBid({ fn, args }: SignedCall): [job: number, hostId: number] {
  try {
    const [job, hostId] = args.slice(0, 2).map((a) => scValToNative(xdr.ScVal.fromXdr(a, 'base64')) as unknown)
    if (fn === 'bid' && Number.isInteger(job) && Number.isInteger(hostId)) return [job as number, hostId as number]
  } catch {
    // not a value at all
  }
  throw bad('a signed bid')
}
