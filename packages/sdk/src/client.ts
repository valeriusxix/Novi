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
  openOwnJob,
  openResult,
  refusal,
  roundAt,
  sealComplaint,
  sealJob,
  sealKeyFrom,
  sealOffer,
  stroopsToXlm,
  summarize,
  TxRejectedError,
  workProblem,
  type BeaconInfo,
  type Caller,
  type FullJob,
  type Job,
  type MarketConfig,
  type MarketContract,
  type SealKey,
  type SentTx,
  type Terms,
  type Weights,
  type Work,
} from '@market/core'
import { checkLeftOut, type LeftOut } from './audit.ts'
import { OperatorError } from './http.ts'

/** Seconds between the end of bidding and the moment the seals open, as in the contract. */
export const OPENING_DELAY = 6

/** What a client asks for. Amounts are in stroops, times in seconds. */
export interface Posting {
  work: Work
  /** What everybody may know. Without it the market writes one, which for custom work says next to nothing. */
  summary?: string
  /** The most the client pays. Nobody can see it until bidding is over. */
  budget: bigint
  /** What goes into escrow, for all to see. Default: a round number above the budget (`lockFor`). */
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
  /** Hosts rated below this (out of 1000) cannot bid. A new host has 300. Default 0, so everyone can. */
  minRating?: number
}

/** A posting made ready for the contract. */
export interface Prepared {
  terms: Terms
  budgetBox: Uint8Array
  sealedJob: Uint8Array
  /** A complaint about the result has to show this to the judge. */
  full: FullJob
}

export interface PostedJob {
  id: number
  /** The transaction, if whoever sent it said which it was. */
  hash?: string
  full: FullJob
}

/** The next round number: 1, 2 or 5 with zeros, no smaller than this. */
function roundUp(amount: bigint): bigint {
  for (let step = 10n; ; step *= 10n) for (const n of [1n, 2n, 5n]) if (n * step >= amount) return n * step
}

const coin = () => (randomBytes(1)[0] & 1) === 1

/**
 * What a job with this budget locks, unless its client says otherwise. Anyone
 * can see it, and it should not give the budget away: it is a round number with
 * at least a fifth to spare, and every other time the round number after that.
 * So the budget can be anything from about a fifth of the lock to five sixths.
 *
 * `most`: what the client can or may lock, if that rules the larger one out.
 */
export function lockFor(budget: bigint, { minLock, postFee }: Pick<MarketConfig, 'minLock' | 'postFee'>, { most, larger = coin() }: { most?: bigint; larger?: boolean } = {}): bigint {
  const needed = [(budget * 6n + 4n) / 5n, budget + postFee, minLock].reduce((a, b) => (a > b ? a : b))
  const small = roundUp(needed)
  const large = roundUp(small + 1n)
  return larger && (most === undefined || large <= most) ? large : small
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** How long to look for a job after its posting ended in an error that leaves open what became of it. */
const LOOK_FOR_MS = 30_000

/** Whether this error means for certain that a call had no effect: the market or the network refused it, or the operator before it sent it. */
const isRefused = (e: unknown) => refusal(e) !== undefined || e instanceof TxRejectedError || (e instanceof OperatorError && (e.status < 500 || e.status === 503))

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
    const config = await this.market.config(true)
    const { sealKey, minLock, postFee } = config
    const lock = p.lock ?? lockFor(p.budget, config)
    if (lock - postFee < p.budget) throw new Error(`the lock must cover the budget and the ${stroopsToXlm(postFee)} XLM that posting costs`)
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
      sealedJob: sealJob(full, me, sealKey, this.key.rawSecretKey()),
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
        minRating: p.minRating ?? 0,
      },
    }
  }

  /** Put up a job, with its money. */
  async post(p: Posting): Promise<PostedJob> {
    const ready = await this.prepare(p)
    return this.follow(ready, () => this.market.send(this.caller, calls.post(this.key.publicKey(), ready.terms, ready.budgetBox, ready.sealedJob)))
  }

  /**
   * Send a posting, and find the job that came of it. Which one that is comes
   * from the market and not from whoever sent it, who could be wrong or lie. An
   * answer can also get lost: the money is locked then, and the job is there.
   */
  async follow({ terms, full }: Prepared, send: () => Promise<{ hash?: string }>): Promise<PostedJob> {
    let sent: { hash?: string } | undefined
    let failure: unknown
    try {
      sent = await send()
    } catch (e) {
      failure = e
    }
    for (const giveUpAt = Date.now() + LOOK_FOR_MS; ; await pause(2000)) {
      const id = await this.market.posted(this.key.publicKey(), terms.details).catch(() => undefined)
      if (id !== undefined) return { id, hash: sent?.hash, full }
      if (isRefused(failure)) throw failure
      if (Date.now() > giveUpAt) {
        const why = failure instanceof Error ? failure.message : 'the job was sent, and it is not in the market yet'
        throw new Error(`it is not certain whether the job was posted: ${why}. Look at your jobs in a few minutes, before you post it again`, { cause: failure })
      }
    }
  }

  /**
   * The full job behind one that this account posted, out of the market: there
   * is no copy to keep. Undefined if it is somebody else's, is no longer kept, or
   * was sealed for an operator who has been replaced since.
   */
  async full(job: Job): Promise<FullJob | undefined> {
    if (job.client !== this.key.publicKey()) return undefined
    const [letter, { sealKey }] = await Promise.all([this.market.paper(job.id, 'job'), this.market.config()])
    return letter && openOwnJob(letter, job.client, job.terms.details, sealKey, this.key.rawSecretKey())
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

  /**
   * Send the result to the judge. This puts up a deposit, which is lost if the
   * judge sides with the host. `kept`: the full job, if there is a copy of it.
   */
  async reject(job: Job, reason: string, kept?: FullJob): Promise<SentTx> {
    // A complaint about another job is a lost one, so a copy that got mixed up is of no use.
    const isIt = (f?: FullJob) => f !== undefined && Buffer.from(detailsHash(f)).equals(Buffer.from(job.terms.details))
    const full = isIt(kept) ? kept : await this.full(job)
    if (!full || !isIt(full)) throw new Error('the text of this job is not here and no longer in the market, and without it the judge cannot decide')
    const replySecret = this.replyKey(job.terms.details).secret.toString(16)
    return this.market.send(this.caller, calls.reject(job, sealComplaint({ reason, job: full, replySecret }, this.market.tag(job.id), job.judgeKey)))
  }

  /** Call off a job that nobody has bid on. */
  cancel(id: number): Promise<SentTx> {
    return this.market.send(this.caller, calls.cancel(id))
  }
}
