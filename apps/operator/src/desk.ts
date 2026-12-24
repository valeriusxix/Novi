import { createHash } from 'node:crypto'
import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types'
import { scValToNative, xdr } from '@stellar/stellar-sdk'
import { isOver, refusal, sendSignedCall, signatureOfCall, TxRejectedError, TxUnknownError, type CallSignature, type MarketContract, type SentTx, type SignedCall } from '@market/core'
import { ClientLimiter } from './limits.ts'
import { MAX_FEE, type Sponsors } from './sponsor.ts'
import { X402_NETWORK, type Till } from './till.ts'
import { RequestError } from './util.ts'

/** Calls that an account may have sent for it. Each is only good with that account's own signature. */
const SPONSORED = new Set(['register', 'top_up', 'withdraw', 'post', 'bid', 'cancel', 'deliver', 'hand_back', 'approve', 'reject'])
/** Those among them, and the paid ones, that somebody loses money over if they come too late. */
const URGENT = new Set(['deliver', 'hand_back', 'approve', 'reject', 'post_paid', 'bid_paid'])
const REMEMBER_MS = 10 * 60_000

export interface DeskOptions {
  market: MarketContract
  /** The operator's account. Its signature is never lent to anybody's call. */
  operator: string
  /** Pay the fees for other people's calls. */
  sponsors: Pick<Sponsors, 'send' | 'addresses'>
  till: Pick<Till, 'price' | 'signature'>
  /** Calls a minute that are sent for one account. Default 12. */
  callsPerAccount?: number
}

export type PaidAnswer = { price: PaymentRequirements; about: string } | { body: Record<string, unknown>; receipt?: SettleResponse }
export type Paid = { payload: PaymentPayload; id: string }

/** Does what comes in over HTTP. */
export class Desk {
  /** Answers to paid requests, so that one that is repeated (because the answer got lost) is not done twice. */
  private answered = new Map<string, Promise<PaidAnswer>>()
  /** The same for the calls that came without a payment. */
  private called = new Map<string, Promise<SentTx>>()
  private readonly accounts: ClientLimiter

  constructor(private readonly opts: DeskOptions) {
    const perMinute = opts.callsPerAccount ?? 12
    this.accounts = new ClientLimiter(perMinute / 60, perMinute)
  }

  /** Send a call for the account that signed it, and pay the fee. */
  async call(call: SignedCall): Promise<SentTx> {
    if (!SPONSORED.has(call.fn)) throw new RequestError(400, `"${call.fn}" is not a call that is sent for others`)
    const { account, id, until } = this.signature(call)
    // Signatures are on chain for all to see. With old ones, anybody could use up what an account may send.
    if (until < (await this.opts.market.server.getLatestLedger()).sequence) throw new RequestError(409, 'the signature is no longer good. Sign the call again')
    return once(this.called, id, () => this.send(call, account))
  }

  /**
   * Who signed it. A call takes one account's signature, and that account then
   * counts as the one that asks. So the signature has to be real: by its name
   * alone, anybody could use up what that account may send.
   */
  private signature(call: SignedCall): CallSignature {
    const signature = signatureOfCall(this.opts.market.id, call)
    if (!signature) throw new RequestError(400, 'the call must be signed by the account it is for, and by nobody else')
    return signature
  }

  private async send(call: SignedCall, signer: string): Promise<SentTx> {
    const { market, sponsors, operator } = this.opts
    // By address alone, somebody with many addresses could have all the room.
    if (!this.accounts.take(signer)) throw new RequestError(429, 'too many calls for this account in a minute, try again soon')
    try {
      return await sponsors.send(URGENT.has(call.fn), (payer) => sendSignedCall(market.server, payer, market.id, call, { ours: [operator, ...sponsors.addresses], maxFee: MAX_FEE }))
    } catch (e) {
      const why = refusal(e)
      if (why) throw new RequestError(409, `the market refused: ${why}`)
      if (e instanceof TxRejectedError) throw new RequestError(409, plain(e.message))
      if (e instanceof TxUnknownError) throw new RequestError(504, `the network does not say yet whether this worked (transaction ${e.tx.hash}). Look at the market before you try again`)
      throw e
    }
  }

  /** `POST /x402/jobs`: put up a job, with the money that comes with the request. */
  async post(call: SignedCall, payment?: Paid): Promise<PaidAnswer> {
    const [client, terms] = readArgs(call, 'post_paid', 4) as [unknown, { lock?: unknown }]
    if (typeof terms?.lock !== 'bigint' || terms.lock <= 0n) throw bad('the lock')
    return this.paid(call, client, terms.lock, 'Puts up the job. The money goes into escrow in the market contract.', payment)
  }

  /** `POST /x402/jobs/:id/bids`: bid for a job, with the deposit that comes with the request. */
  async bid(jobId: number, call: SignedCall, payment?: Paid): Promise<PaidAnswer> {
    const { market } = this.opts
    const [bidFor, hostId, , , , paid] = readArgs(call, 'bid_paid', 6)
    if (bidFor !== jobId) throw new RequestError(400, 'the signed bid is for another job')
    if (typeof hostId !== 'number' || typeof paid !== 'bigint' || paid <= 0n) throw bad('the bid')
    const [job, host] = await Promise.all([market.job(jobId).catch(orRefuse(404)), market.host(hostId).catch(orRefuse(404))])
    // Said before anybody signs a payment for it. The contract checks it again.
    if (isOver(job.state) || Date.now() / 1000 >= job.terms.closesAt) throw new RequestError(409, 'bidding for this job is over')
    return this.paid(call, host.account, paid, `Bids for job ${jobId}. The money is the deposit, and stays the host's own in the market.`, payment)
  }

  /**
   * Name the price, or take the payment and send it with its call. They are one
   * transaction: what the market refuses costs nothing.
   */
  private async paid(call: SignedCall, payer: unknown, amount: bigint, about: string, payment?: Paid): Promise<PaidAnswer> {
    const { till } = this.opts
    if (this.signature(call).account !== payer) throw new RequestError(400, 'the call must be signed by the account it is for')
    const price = await till.price(amount)
    if (!payment) return { price, about }
    return once(this.answered, payment.id, async () => {
      const transfer = await till.signature(payment.payload, price, payer)
      const { hash, returnValue, ledger } = await this.send({ ...call, auth: [...call.auth, transfer] }, payer)
      return { body: { hash, returnValue, ledger }, receipt: { success: true, transaction: hash, network: X402_NETWORK, payer } }
    })
  }
}

/** Do a request once, however often it comes. */
function once<T>(answers: Map<string, Promise<T>>, id: string, work: () => Promise<T>): Promise<T> {
  const before = answers.get(id)
  if (before) return before
  const answer = work()
  answers.set(id, answer)
  const forget = () => answers.delete(id)
  answer.then(
    () => setTimeout(forget, REMEMBER_MS).unref(),
    // There was no room for it, so nothing was done: it can come again.
    (e) => (e instanceof RequestError && (e.status === 429 || e.status === 503) ? forget() : setTimeout(forget, REMEMBER_MS).unref()),
  )
  return answer
}

export const requestId = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** The first line of what the RPC says, which has the reason. The rest is a log. */
const plain = (message: string) => message.split('\n')[0].slice(0, 300)

const orRefuse = (status: number) => (e: unknown): never => {
  const why = refusal(e)
  throw why ? new RequestError(status, why) : e
}

// ── Reading requests ─────────────────────────────────────────────────────────

const bad = (what: string) => new RequestError(400, `${what} is missing or is not what it should be`)

export function readCall(v: Record<string, unknown>): SignedCall {
  const texts = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 10 && x.every((s) => typeof s === 'string' && /^[A-Za-z0-9+/=]+$/.test(s))
  if (typeof v.fn !== 'string') throw bad('fn')
  if (!texts(v.args)) throw bad('args (base64)')
  if (!texts(v.auth)) throw bad('auth (base64)')
  return { fn: v.fn, args: v.args, auth: v.auth }
}

/** The arguments of a signed call, as plain values. */
function readArgs({ fn, args }: SignedCall, wanted: string, n: number): unknown[] {
  if (fn !== wanted || args.length !== n) throw bad(`a signed call to ${wanted}`)
  try {
    return args.map((a) => scValToNative(xdr.ScVal.fromXdr(a, 'base64')) as unknown)
  } catch {
    throw bad('args')
  }
}
