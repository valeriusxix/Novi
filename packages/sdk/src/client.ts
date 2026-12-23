import { randomBytes } from '@noble/hashes/utils.js'
import type { Keypair } from '@stellar/stellar-sdk'
import {
  BEACON,
  budgetTag,
  calls,
  CLIENT,
  detailsHash,
  isOver,
  KeyCaller,
  openResult,
  roundAt,
  sealComplaint,
  sealJob,
  sealKeyFrom,
  sealOffer,
  stroopsToXlm,
  workProblem,
  type BeaconInfo,
  type Caller,
  type FullJob,
  type Job,
  type MarketContract,
  type SealKey,
  type SentTx,
  type Terms,
  type Weights,
  type Work,
} from '@market/core'
import { checkLeftOut, type LeftOut } from './audit.ts'
import { summarize } from './summary.ts'

/** Seconds between the end of bidding and the moment the seals open, as in the contract. */
export const OPENING_DELAY = 6

/** What a client asks for. Amounts are in stroops, times in seconds. */
export interface Posting {
  work: Work
  /** What everybody may know. Without it the market writes one, which for custom work says next to nothing. */
  summary?: string
  /** The most the client pays. Nobody can see it until bidding is over. */
  budget: bigint
  /** What goes into escrow, for all to see. Default: a round number above the budget, and no less than the market's minimum. */
  lock?: bigint
  /** What counts for how much. Default: price 50, rating 30, time 20. */
  weights?: Weights
  /** How long bidding stays open, up to a day. Default 15 minutes. */
  window?: number
  /** The most time a host may ask for. Default an hour. */
  maxTime?: number
  /** How long the client has to look at the result before the host is paid anyway. Default a day. */
  reviewTime?: number
  /** Whether the next best bid takes over if the winner lets the job down. Default yes. */
  fallback?: boolean
}

/** A posting made ready for the contract. */
export interface Prepared {
  terms: Terms
  budgetBox: Uint8Array
  sealedJob: Uint8Array
  /** Keep this: a complaint about the result has to show it to the judge. */
  full: FullJob
}

export interface PostedJob {
  id: number
  hash: string
  full: FullJob
}

/** A round number above the budget: 1, 2 or 5 with zeros, and with a fifth to spare. Anyone can see it, so it should not give the budget away. */
export function roundLock(budget: bigint): bigint {
  for (let step = 10n; ; step *= 10n) for (const n of [1n, 2n, 5n]) if (n * step * 5n >= budget * 6n) return n * step
}

/** What a job with this budget locks, unless its client says otherwise. */
export const lockFor = (budget: bigint, minLock: bigint): bigint => {
  const lock = roundLock(budget)
  return lock > minLock ? lock : minLock
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface ClientOptions {
  market: MarketContract
  /** The client's account. For privacy, one that was paid from the private pool and is used for nothing else. */
  key: Keypair
  /** How its calls are sent. Default: its own transactions. */
  caller?: Caller
  beacon?: BeaconInfo
}

/** The side of the market that has work to do. */
export class MarketClient {
  readonly market: MarketContract
  readonly key: Keypair
  readonly caller: Caller
  private beacon: BeaconInfo

  constructor(opts: ClientOptions) {
    this.market = opts.market
    this.key = opts.key
    this.caller = opts.caller ?? new KeyCaller(opts.key)
    this.beacon = opts.beacon ?? BEACON
  }

  /** The key a job's result is sealed for. It follows from the account and the job, so there is nothing to keep. */
  replyKey(details: Uint8Array): SealKey {
    return sealKeyFrom(this.key.rawSecretKey(), `reply/${Buffer.from(details).toString('hex')}`)
  }

  /** Seal a posting. `delay` is how long it may take to get to the chain, if that is more than a moment. */
  async prepare(p: Posting, delay = 0): Promise<Prepared> {
    const problem = workProblem(p.work)
    if (problem) throw new Error(problem)
    if (p.budget <= 0n) throw new Error('the budget must be more than nothing')
    const { sealKey, minLock } = await this.market.config(true)
    const lock = p.lock ?? lockFor(p.budget, minLock)
    if (lock < p.budget) throw new Error('the lock must cover the budget')
    if (lock < minLock) throw new Error(`the lock must be at least ${stroopsToXlm(minLock)} XLM in this market`)
    const full: FullJob = { work: p.work, salt: Buffer.from(randomBytes(32)).toString('hex') }
    const details = detailsHash(full)
    const me = this.key.publicKey()
    const closesAt = Math.ceil(Date.now() / 1000) + (p.window ?? 900) + delay
    const round = roundAt(this.beacon, closesAt + OPENING_DELAY)
    const budget = sealOffer({ price: p.budget, time: 0 }, { tag: budgetTag(this.market.id, me, details), who: CLIENT, round }, { operator: sealKey, beacon: this.beacon })
    return {
      full,
      budgetBox: budget.box,
      sealedJob: sealJob(full, me, sealKey),
      terms: {
        kind: p.work.kind,
        summary: p.summary?.trim() || summarize(p.work).text,
        details,
        replyKey: this.replyKey(details).publicKey,
        lock,
        budget: budget.commitment,
        weights: p.weights ?? { price: 50, rating: 30, time: 20 },
        closesAt,
        maxTime: p.maxTime ?? 3600,
        reviewTime: p.reviewTime ?? 86_400,
        fallback: p.fallback ?? true,
      },
    }
  }

  /** Put up a job, with its money. */
  async post(p: Posting): Promise<PostedJob> {
    const { terms, budgetBox, sealedJob, full } = await this.prepare(p)
    const sent = await this.market.send(this.caller, calls.post(this.key.publicKey(), terms, budgetBox, sealedJob))
    return { id: Number(sent.returnValue), hash: sent.hash, full }
  }

  /** Wait until a job is where you want it, or over. */
  async waitFor(id: number, there: (job: Job) => boolean, { onChange, signal, pollMs = 2000 }: { onChange?: (job: Job) => void; signal?: AbortSignal; pollMs?: number } = {}): Promise<Job> {
    let seen = ''
    let failures = 0
    for (;;) {
      signal?.throwIfAborted()
      try {
        const job = await this.market.job(id)
        failures = 0
        const now = `${job.state}/${job.bids.length}`
        if (now !== seen) onChange?.(job)
        seen = now
        if (there(job) || isOver(job.state)) return job
      } catch (e) {
        if (++failures >= 10) throw e // the RPC may be behind for a moment, or away for a while
      }
      await pause(pollMs)
    }
  }

  /** The result of a job, once it is there. */
  async result(job: Job): Promise<{ output: unknown } | undefined> {
    const letter = await this.market.paper(job.id, 'result')
    return letter && openResult(letter, this.market.tag(job.id), this.replyKey(job.terms.details))
  }

  /** The bids that the operator left out of a job, and whether it had a reason (see audit.ts). */
  leftOut(job: Job): Promise<LeftOut[]> {
    return checkLeftOut(this.market, job, this.beacon)
  }

  /** Pay the host, and give it one to five stars. */
  approve(id: number, stars: number): Promise<SentTx> {
    return this.market.send(this.caller, calls.approve(id, stars))
  }

  /** Send the result to the judge. This puts up a deposit, which is lost if the judge sides with the host. */
  async reject(job: Job, reason: string, full: FullJob): Promise<SentTx> {
    const { judgeKey } = await this.market.config(true) // the judge can only read what is sealed for the key it has now
    const replySecret = this.replyKey(job.terms.details).secret.toString(16)
    return this.market.send(this.caller, calls.reject(job, sealComplaint({ reason, job: full, replySecret }, this.market.tag(job.id), judgeKey)))
  }

  /** Call off a job that nobody has bid on. */
  cancel(id: number): Promise<SentTx> {
    return this.market.send(this.caller, calls.cancel(id))
  }
}
