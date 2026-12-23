import { calls, isOver, JobWatch, roundTime, type Beacon, type Call, type Caller, type Job } from '@market/core'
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
  /**
   * Steps to take at the same time. Default 4. They all go through one account,
   * which has one transaction in a ledger, so more than a few would only stand
   * in line there, where a job that matters more could not go past them.
   */
  atOnce?: number
}

/**
 * Takes every job to its next step when its time has come: awards it once
 * bidding is over, and moves it on when somebody lets a deadline pass.
 *
 * It keeps nothing of its own. Whatever it needs is in the contract, so it can
 * stop at any moment, and start again anywhere with the operator's key.
 *
 * If more is due than it gets done, awards go first, and `inTurn` says which.
 * So somebody who posts a great many small jobs pays for each of them, and does
 * not hold up the others.
 */
export class Keeper {
  private readonly watch: JobWatch
  private busy = new Set<number>()
  /** Steps begun so far. */
  private turn = 0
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
    // A job whose step is being taken is about to change, and is read again after that.
    await this.watch.look({ skip: (id) => this.busy.has(id) })
    for (const id of this.failed.keys()) if (!jobs.has(id)) this.failed.delete(id)
    let ready = [...jobs.values()].filter((job) => this.isDue(job) && !this.busy.has(job.id) && Date.now() / 1000 >= (this.failed.get(job.id)?.until ?? 0))
    while (ready.length > 0 && this.busy.size < (this.opts.atOnce ?? 4)) {
      const { id } = inTurn(ready, this.turn++)
      ready = ready.filter((job) => job.id !== id)
      this.busy.add(id)
      void this.step(id).finally(() => this.busy.delete(id))
    }
  }

  private isDue(job: Job): boolean {
    return Date.now() / 1000 >= nextStepAt(job, this.opts.beacon)
  }

  private async step(id: number): Promise<void> {
    const { market, caller } = this.opts
    try {
      // What was seen of it may be from a while ago.
      const job = await market.job(id)
      this.watch.note(job)
      if (isOver(job.state) || !this.isDue(job)) return
      const { call, why } = await this.next(job)
      const { hash } = await market.send(caller, call)
      this.failed.delete(id)
      this.log(`job ${id}: ${why} (${hash})`)
      this.watch.note(await market.job(id))
    } catch (e) {
      const times = (this.failed.get(id)?.times ?? 0) + 1
      this.failed.set(id, { times, until: Date.now() / 1000 + Math.min(60, 2 ** times) })
      this.log(`job ${id}: trying again, as this failed: ${errText(e)}`)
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

/**
 * Which of the jobs that are due comes next. Awards do: only the operator can
 * make them, and there is a time after which it cannot. Everything else can wait
 * a little, and anyone else can do it.
 *
 * Every other turn goes to the job with the most money in it, and the turn in
 * between to the one that has waited longest. So neither a great many small jobs
 * nor a few large ones can keep all the others from their turn.
 */
export function inTurn(due: Job[], turn: number): Job {
  const isAward = (j: Job) => j.state === 'rematch' || (j.state === 'open' && j.bids.length > 0)
  const byMoney = (a: Job, b: Job) => (a.terms.lock === b.terms.lock ? 0 : a.terms.lock > b.terms.lock ? -1 : 1)
  const byWait = (a: Job, b: Job) => a.terms.closesAt - b.terms.closesAt || a.id - b.id
  return due.reduce((a, b) => ((Number(isAward(b)) - Number(isAward(a)) || (turn % 2 === 0 ? byMoney(a, b) : 0) || byWait(a, b)) > 0 ? b : a))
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
