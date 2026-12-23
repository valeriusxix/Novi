import { coreSecondsIn, isSealKey, JobWatch, refusal, resultProblem, stroopsToXlm, xlmToStroops, type Job, type Offer, type WorkKind } from '@market/core'
import { runWork } from '@market/runner'
import type { HostClient } from '@market/sdk'
import { priceWhenBusy, readPrices } from './prices.ts'

export interface AgentOptions {
  host: HostClient
  /** What work costs (see prices.ts). */
  price: string
  /** Seconds it promises for each core-second of work, on top of `OVERHEAD`. Default 3. A lower number wins more, and leaves less room when things go wrong. */
  pace?: number
  /** Hugging Face model id for `generate`. Without one it leaves that kind of work alone. */
  model?: string
  /** Jobs it takes on at once. Default 2. */
  maxJobs?: number
  /** The most it puts up as a deposit for one job, in stroops. The client sets the deposit, with what it locks. Default 5 XLM. */
  maxDeposit?: bigint
  /** The most it puts up for each stroop it asks. Default 10. */
  maxDepositRatio?: number
  /** Milliseconds between looks at the market. Default 2000. */
  pollMs?: number
  log?: (message: string) => void
}

/** Seconds that go by around the work itself: noticing that it won, reading the job, and handing in the result. */
const OVERHEAD = 40
/** Seconds that have to be left of the bidding for a bid to arrive in time. */
const BID_TAKES = 6

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * A host that runs by itself. It bids for every job it can do at a price that
 * follows from what the job says of itself, and does the ones it wins.
 *
 * Everything it has to remember is in the market, so it can be restarted at
 * any time. A job it had begun is then begun again, if there is time left.
 */
export class HostAgent {
  private readonly prices: (kind: WorkKind) => bigint | undefined
  private readonly log: (message: string) => void
  /** Open jobs it has decided about: a bid is out, or it stays away. */
  private decided = new Set<number>()
  /** Jobs it has bid for that are not over, and those among them it is working on. */
  private standing = new Set<number>()
  private working = new Map<number, AbortController>()
  private readonly watch: JobWatch
  /** Jobs where the operator left our bid out, once that has been looked into. */
  private audited = new Set<number>()
  /** Set when the operator turned out to have left out a good bid of ours. */
  private cheated = false
  private timer?: NodeJS.Timeout

  constructor(private readonly opts: AgentOptions) {
    this.prices = readPrices(opts.price)
    this.log = opts.log ?? console.log
    this.watch = new JobWatch(opts.host.market)
  }

  /** What it can do. */
  get kinds(): WorkKind[] {
    return this.opts.model ? ['primes', 'hash', 'generate'] : ['primes', 'hash']
  }

  start(): void {
    const look = async () => {
      await this.look().catch((e) => this.log(`could not look at the market: ${errText(e)}`))
      if (this.timer) this.timer = setTimeout(look, this.opts.pollMs ?? 2000)
    }
    this.timer = setTimeout(look, 0)
  }

  /** Stop at once. Work in progress is dropped, and costs the deposit unless the agent is back in time. */
  stop(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    for (const work of this.working.values()) work.abort(new Error('the host was stopped'))
  }

  /** Read the market, bid for what is new, and start on what it has won. */
  async look(): Promise<void> {
    const id = await this.opts.host.id()
    const mine = (job: Job) => job.bids.find((b) => b.hostId === id)
    // All jobs that go on, and not only the latest: one that was won before a restart may be an old one by now.
    const read = await this.watch.look({ close: (job) => mine(job) !== undefined })
    // Also in jobs that are over: a job can end with the award that left our bid out.
    for (const job of read) if (mine(job)?.unreadable && !this.audited.has(job.id)) void this.audit(job, id)
    // A bid takes a ledger, so the job whose bidding ends first comes first.
    const jobs = [...this.watch.jobs.values()].sort((a, b) => a.terms.closesAt - b.terms.closesAt || a.id - b.id)
    const mayNeedUs = (job: Job, bid = mine(job)) => bid && !bid.tried && !bid.unreadable && job.state !== 'delivered' && job.state !== 'disputed'
    this.standing = new Set(jobs.filter((j) => mayNeedUs(j)).map((j) => j.id))
    for (const job of jobs) {
      if (job.state === 'working' && job.winner?.hostId === id && !this.working.has(job.id)) void this.work(job)
      if (job.state === 'open' && !mine(job) && !this.decided.has(job.id)) await this.consider(job)
    }
  }

  /** The operator left our bid out of a job. It has to have shown that the bid does not open, and we know that ours do. */
  private async audit(job: Job, id: number): Promise<void> {
    this.audited.add(job.id)
    try {
      const mine = (await this.opts.host.leftOut(job)).find((l) => l.hostId === id)
      if (mine?.fair !== false) return this.log(`the operator left our bid for job ${job.id} out, ${mine?.fair ? 'and it does not open' : 'and why cannot be told any more'}`)
      this.cheated = true
      this.log(`WARNING: the operator left out our bid for job ${job.id} although it opens. It cannot be trusted, so this host bids no more in this market`)
    } catch (e) {
      this.audited.delete(job.id) // again with the next look
      this.log(`could not check why the operator left out our bid for job ${job.id}: ${errText(e)}`)
    }
  }

  /** What it would do a job for, or undefined if it would rather not. */
  offer(job: Pick<Job, 'terms' | 'deposit' | 'escrow'>): Offer | undefined {
    const { terms, deposit, escrow } = job
    const { maxDeposit = xlmToStroops('5'), maxDepositRatio = 10 } = this.opts
    const kind = terms.kind as WorkKind
    const size = coreSecondsIn(terms.summary)
    const price = this.kinds.includes(kind) ? this.prices(kind) : undefined
    if (price === undefined || size === undefined || !isSealKey(terms.replyKey)) return undefined
    const ask = priceWhenBusy(price * BigInt(size), this.working.size)
    const time = OVERHEAD + Math.ceil(size * (this.opts.pace ?? 3))
    // A deposit is a tenth of what the client locks, so a client can ask for a big one with a small job.
    if (deposit > maxDeposit || deposit > ask * BigInt(maxDepositRatio)) return undefined
    // More than there is in escrow is more than the client's budget, whatever that is.
    return ask <= escrow && time <= terms.maxTime ? { price: ask, time } : undefined
  }

  private async consider(job: Job): Promise<void> {
    const { host, maxJobs = 2 } = this.opts
    if (this.cheated || this.standing.size >= maxJobs) return // there may be room before bidding ends
    const left = job.terms.closesAt - Date.now() / 1000
    const offer = left >= BID_TAKES && job.client !== host.key.publicKey() ? this.offer(job) : undefined
    this.decided.add(job.id)
    if (!offer) return
    try {
      await host.bid(job, offer)
      this.standing.add(job.id)
      this.log(`bid for job ${job.id}, with a deposit of ${stroopsToXlm(job.deposit)} XLM`)
    } catch (e) {
      this.log(`could not bid for job ${job.id}: ${refusal(e) ?? errText(e)}`)
    }
  }

  /** Do a job that it has won. */
  private async work(job: Job): Promise<void> {
    const { host, model } = this.opts
    const stop = new AbortController()
    this.working.set(job.id, stop)
    try {
      const found = await host.open(job)
      // The kind and the size that the job named are what we priced. Anything else is not what we agreed to.
      if ('problem' in found) return void (await this.handBack(job, found.problem))
      const { full } = found
      this.log(`won job ${job.id}, working on it`)
      let output: unknown
      try {
        const left = job.dueAt! * 1000 - Date.now()
        output = await runWork(full.work, { model, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(0, left))]) })
      } catch (e) {
        if (stop.signal.aborted) throw e
        return void (await this.handBack(job, errText(e)))
      }
      const tooLong = resultProblem(output)
      if (tooLong) return void (await this.handBack(job, tooLong))
      await this.untilDone(job, () => host.deliver(job, output))
      this.log(`delivered job ${job.id}`)
    } catch (e) {
      this.log(`job ${job.id} came to nothing: ${refusal(e) ?? errText(e)}`)
    } finally {
      // Kept as "working" until the market has moved on, or the next look would start it again.
      setTimeout(() => this.working.delete(job.id), 15_000).unref()
    }
  }

  /** This costs half the deposit, which is less than to miss the deadline. If the job was not the one that was posted, the judge can give it back. */
  private async handBack(job: Job, why: string): Promise<void> {
    this.log(`handing job ${job.id} back: ${why}`)
    const { claimed } = await this.opts.host.handBack(job.id)
    if (claimed) this.log(`job ${job.id}: the judge is asked for the ${stroopsToXlm(job.deposit / 2n)} XLM that this cost`)
  }

  /** Try again while there is time: a deposit is at stake, and the RPC may only be away for a moment. */
  private async untilDone(job: Job, step: () => Promise<unknown>): Promise<void> {
    for (;;) {
      try {
        return void (await step())
      } catch (e) {
        if (refusal(e) || Date.now() / 1000 > job.dueAt!) throw e
        await new Promise((r) => setTimeout(r, 2000))
      }
    }
  }
}
