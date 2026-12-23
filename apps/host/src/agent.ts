import { isOver, isSealKey, refusal, type Job, type Offer, type WorkKind } from '@market/core'
import { runWork } from '@market/runner'
import { coreSecondsIn, summarize, type HostClient } from '@market/sdk'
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
  /** Jobs it has decided about: a bid is out, or it stays away. */
  private decided = new Set<number>()
  /** Jobs it has bid for that are not over, and those among them it is working on. */
  private standing = new Set<number>()
  private working = new Map<number, AbortController>()
  private timer?: NodeJS.Timeout

  constructor(private readonly opts: AgentOptions) {
    this.prices = readPrices(opts.price)
    this.log = opts.log ?? console.log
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
    const { host } = this.opts
    const id = await host.id()
    const latest = await host.market.recent(20)
    const seen = new Set(latest.map((j) => j.id))
    const older = await Promise.all([...this.standing].filter((n) => !seen.has(n)).map((n) => host.market.job(n)))
    for (const job of [...latest, ...older]) {
      const mine = job.bids.some((b) => b.hostId === id)
      if (mine && !isOver(job.state) && job.state !== 'delivered' && job.state !== 'disputed') this.standing.add(job.id)
      else this.standing.delete(job.id)
      if (mine) this.decided.add(job.id)
      if (job.state === 'working' && job.winner?.hostId === id && !this.working.has(job.id)) void this.work(job)
      if (job.state === 'open' && !this.decided.has(job.id)) await this.consider(job)
    }
  }

  /** What it would do a job for, or undefined if it would rather not. */
  offer(job: Pick<Job, 'terms'>): Offer | undefined {
    const { terms } = job
    const kind = terms.kind as WorkKind
    const size = coreSecondsIn(terms.summary)
    const price = this.kinds.includes(kind) ? this.prices(kind) : undefined
    if (price === undefined || size === undefined || !isSealKey(terms.replyKey)) return undefined
    const ask = priceWhenBusy(price * BigInt(size), this.working.size)
    const time = OVERHEAD + Math.ceil(size * (this.opts.pace ?? 3))
    // More than the client has locked is more than its budget, whatever that is.
    return ask <= terms.lock && time <= terms.maxTime ? { price: ask, time } : undefined
  }

  private async consider(job: Job): Promise<void> {
    const { host, maxJobs = 2 } = this.opts
    if (this.standing.size >= maxJobs) return // there may be room before bidding ends
    const left = job.terms.closesAt - Date.now() / 1000
    const offer = left >= BID_TAKES && job.client !== host.key.publicKey() ? this.offer(job) : undefined
    this.decided.add(job.id)
    if (!offer) return
    try {
      await host.bid(job, offer)
      this.standing.add(job.id)
      this.log(`bid for job ${job.id}`)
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
      const full = await host.handover(job)
      // The kind and the size that the job named are what we priced. More than that is not what we agreed to.
      if (!full || full.work.kind !== job.terms.kind) return void (await this.handBack(job, 'it is not the job that was posted'))
      if ((summarize(full.work).coreSeconds ?? 0) > (coreSecondsIn(job.terms.summary) ?? 0)) return void (await this.handBack(job, 'it is more work than it said'))
      this.log(`won job ${job.id}, working on it`)
      let output: unknown
      try {
        const left = job.dueAt! * 1000 - Date.now()
        output = await runWork(full.work, { model, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(0, left))]) })
      } catch (e) {
        if (stop.signal.aborted) throw e
        return void (await this.handBack(job, errText(e)))
      }
      await this.untilDone(job, () => host.deliver(job, output))
      this.log(`delivered job ${job.id}`)
    } catch (e) {
      this.log(`job ${job.id} came to nothing: ${refusal(e) ?? errText(e)}`)
    } finally {
      // Kept as "working" until the market has moved on, or the next look would start it again.
      setTimeout(() => this.working.delete(job.id), 15_000).unref()
    }
  }

  private async handBack(job: Job, why: string): Promise<void> {
    this.log(`handing job ${job.id} back: ${why}`)
    await this.opts.host.handBack(job.id)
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
