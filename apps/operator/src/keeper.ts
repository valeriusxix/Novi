import { calls, JobWatch, roundTime, type Beacon, type Call, type Caller, type Job } from '@market/core'
import { workOutAward, type Bench } from './award.ts'
import { errText, type Log } from './util.ts'

/** Seconds a ledger's clock can be behind ours. */
const LEDGER_LAG = 5
/** Seconds the contract gives the operator to award a job. */
const AWARD_WITHIN = 3600

export interface KeeperOptions extends Bench {
  /** The operator's account. */
  caller: Caller
  beacon: Beacon
  log?: Log
  /** Milliseconds between looks at the market. Default 2000. */
  pollMs?: number
}

/**
 * Takes every job to its next step when its time has come: awards it once
 * bidding is over, and moves it on when somebody lets a deadline pass.
 *
 * It keeps nothing of its own. Whatever it needs is in the contract, so it can
 * stop at any moment, and start again anywhere with the operator's key.
 */
export class Keeper {
  private readonly watch: JobWatch
  private busy = new Set<number>()
  private failed = new Map<number, { times: number; until: number }>()
  private timer?: NodeJS.Timeout
  private readonly log: Log

  constructor(private readonly opts: KeeperOptions) {
    this.log = opts.log ?? console.log
    this.watch = new JobWatch(opts.market)
  }

  /** Jobs that are still going on. */
  get active(): number {
    return this.watch.jobs.size
  }

  start(): void {
    const look = async () => {
      await this.look().catch((e) => this.log(`could not look at the market: ${errText(e)}`))
      if (this.timer) this.timer = setTimeout(look, this.opts.pollMs ?? 2000)
    }
    this.timer = setTimeout(look, 0)
  }

  /** Stop looking, and wait for the steps that are being taken. */
  async stop(patienceMs = 25_000): Promise<void> {
    clearTimeout(this.timer)
    this.timer = undefined
    for (const giveUpAt = Date.now() + patienceMs; this.busy.size > 0 && Date.now() < giveUpAt; ) await new Promise((r) => setTimeout(r, 100))
  }

  /** Read what is new, and take the steps that are due. */
  async look(): Promise<void> {
    const { jobs } = this.watch
    const isDue = (job: Job) => Date.now() / 1000 >= nextStepAt(job, this.opts.beacon)
    // A job whose step is being taken is about to change, and is read again after that.
    await this.watch.look({ close: isDue, skip: (id) => this.busy.has(id) })
    for (const id of this.failed.keys()) if (!jobs.has(id)) this.failed.delete(id)
    for (const job of jobs.values()) {
      if (!isDue(job) || this.busy.has(job.id) || Date.now() / 1000 < (this.failed.get(job.id)?.until ?? 0)) continue
      this.busy.add(job.id)
      void this.step(job).finally(() => this.busy.delete(job.id))
    }
  }

  private async step(job: Job): Promise<void> {
    const { market, caller } = this.opts
    try {
      const { call, why } = await this.next(job)
      const { hash } = await market.send(caller, call)
      this.failed.delete(job.id)
      this.log(`job ${job.id}: ${why} (${hash})`)
      this.watch.note(await market.job(job.id))
    } catch (e) {
      const times = (this.failed.get(job.id)?.times ?? 0) + 1
      this.failed.set(job.id, { times, until: Date.now() / 1000 + Math.min(60, 2 ** times) })
      this.log(`job ${job.id}: trying again, as this failed: ${errText(e)}`)
    }
  }

  /** The call that takes a job on, now that it is due. */
  private async next(job: Job): Promise<{ call: Call; why: string }> {
    const { id, terms } = job
    switch (job.state) {
      case 'open':
        if (job.bids.length === 0) return { call: calls.cancel(id), why: 'nobody bid, so the client has its money back' }
        if (Date.now() / 1000 > terms.closesAt + AWARD_WITHIN) return { call: calls.cancel(id), why: 'it is too late to award it' }
        return this.award(job)
      case 'rematch':
        if (Date.now() / 1000 > (job.dueAt ?? 0) + LEDGER_LAG) return { call: calls.cancel(id), why: 'it is too late to award it again' }
        return this.award(job)
      case 'working':
        return { call: calls.expire(id), why: `host ${job.winner?.hostId} missed its deadline and loses its deposit` }
      case 'delivered':
        return { call: calls.settle(id), why: 'the client said nothing in time, so the host is paid' }
      case 'disputed':
        return { call: calls.close(id), why: 'the judge did not decide in time, so nobody gets the price' }
      default:
        throw new Error(`nothing is due for a job that is ${job.state}`)
    }
  }

  private async award(job: Job): Promise<{ call: Call; why: string }> {
    const outcome = await workOutAward(job, await this.opts.beacon.signature(job.round), this.opts)
    if ('problem' in outcome) return { call: calls.cancel(job.id), why: `called off, as ${outcome.problem}` }
    const { winner } = outcome
    const why = winner === undefined ? 'no bid is within the limits' : `host ${job.bids[winner].hostId} wins out of ${job.bids.length}`
    return { call: calls.award(job.id, outcome), why }
  }
}

/** When a job needs the operator next, if nobody else does anything before then (unix seconds). */
export function nextStepAt(job: Job, beacon: Pick<Beacon, 'info'>): number {
  switch (job.state) {
    case 'open':
      return job.bids.length === 0 ? job.terms.closesAt + LEDGER_LAG : roundTime(beacon.info, job.round)
    case 'rematch':
      return 0
    default:
      return (job.dueAt ?? 0) + LEDGER_LAG
  }
}
