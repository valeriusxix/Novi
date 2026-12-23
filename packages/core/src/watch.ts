import { isOver, type Job, type MarketContract } from './market.ts'

/**
 * Keeps an eye on every job of a market that is not over, however long ago it
 * was posted. The contract gives the latest jobs in one read, but a job can go
 * on for weeks while many others are posted after it, so "the latest" is never
 * "all of them".
 *
 * It starts by reading back to the first job. After that it reads what is new
 * each time, and the older jobs that go on one by one: now and then, or each
 * time if they are `close`.
 */
export class JobWatch {
  /** Jobs that are not over, as last seen. */
  readonly jobs = new Map<number, Job>()
  /** Jobs below this number have been looked at. */
  private seen = 0
  /** When every job was last read, in case somebody took one a step further before that was due. */
  private readAll = 0

  constructor(
    private readonly market: Pick<MarketContract, 'recent' | 'job'>,
    private readonly everyMs = 30_000,
    /** Jobs to go on watching although they are over. */
    private readonly keep: (job: Job) => boolean = () => false,
  ) {}

  /** Read what is new, and return it, with the jobs that are over by now. `skip`: jobs to leave as they are for now. */
  async look({ close = () => false, skip = () => false }: { close?: (job: Job) => boolean; skip?: (id: number) => boolean } = {}): Promise<Job[]> {
    const read: Job[] = []
    const fresh = new Set<number>()
    let before = 0
    do {
      const page = await this.market.recent(20, before)
      for (const job of page) {
        fresh.add(job.id)
        read.push(job)
        if (!skip(job.id)) this.note(job)
      }
      before = page.at(-1)?.id ?? 0
    } while (before > this.seen)
    this.seen = Math.max(this.seen, ...[...fresh].map((id) => id + 1))

    const all = Date.now() - this.readAll > this.everyMs
    if (all) this.readAll = Date.now()
    const older = [...this.jobs.values()].filter((job) => !fresh.has(job.id) && !skip(job.id) && (all || close(job)))
    // One that cannot be read just now is left as it was, and does not keep the others from being read.
    for (const answer of await Promise.allSettled(older.map((job) => this.market.job(job.id)))) {
      if (answer.status !== 'fulfilled') continue
      this.note(answer.value)
      read.push(answer.value)
    }
    return read
  }

  note(job: Job): void {
    if (isOver(job.state) && !this.keep(job)) this.jobs.delete(job.id)
    else this.jobs.set(job.id, job)
  }
}
