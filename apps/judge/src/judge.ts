import { sha256 } from '@noble/hashes/sha2.js'
import type { Keypair } from '@stellar/stellar-sdk'
import { calls, canonical, detailsHash, JobWatch, JUDGE_WITHIN, KeyCaller, openComplaint, openResult, sealKeyWith, type FullJob, type Job, type MarketContract, type SealKey } from '@market/core'
import { runWork } from '@market/runner'

export interface JudgeOptions {
  market: MarketContract
  /** The judge's account, which signs its verdicts. */
  key: Keypair
  /** What complaints are sealed for: the key that is set in the market, and any it had before. */
  sealKeys: SealKey[]
  /** Milliseconds between looks at the market. Default 5000. */
  pollMs?: number
  /** Jobs it does again at the same time. Default 2. */
  atOnce?: number
  /** The longest it works on one of them. Default 30 minutes. */
  workMs?: number
  log?: (message: string) => void
}

export type Verdict = { payHost: boolean; why: string }

/** A dispute with everything opened that is sealed for the judge. */
export interface Dispute {
  reason: string
  full: FullJob
  output: unknown
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b))

/**
 * A stand-in judge. When a client rejects a result it does the work again and
 * compares, which settles every job whose result can only be one thing. Other
 * kinds of work need a person, who reads the dispute and rules with the
 * commands in main.ts. If nobody does in time, nobody gets the price.
 *
 * A verdict is final, so it is only given on what is there. Whatever is missing
 * may only be missing for a moment, on a server that is behind, and is looked
 * for again. The same goes for anything else that fails: it is tried again,
 * with longer and longer breaks, and holds up no other dispute.
 */
export class Judge {
  private readonly caller: KeyCaller
  private readonly log: (message: string) => void
  private readonly watch: JobWatch
  /** What is known about the disputes that are open: who is right, which work has to be done again to tell, or that only a person can. */
  private known = new Map<number, Verdict | Dispute | 'a person'>()
  private busy = new Set<number>()
  private failed = new Map<number, { times: number; until: number }>()
  private timer?: NodeJS.Timeout
  private readonly stopped = new AbortController()

  constructor(private readonly opts: JudgeOptions) {
    this.caller = new KeyCaller(opts.key)
    this.log = opts.log ?? console.log
    this.watch = new JobWatch(opts.market)
  }

  start(): void {
    const look = async () => {
      await this.look().catch((e) => this.log(`could not look at the market: ${errText(e)}`))
      if (this.timer) this.timer = setTimeout(look, this.opts.pollMs ?? 5000)
    }
    this.timer = setTimeout(look, 0)
  }

  stop(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.stopped.abort(new Error('the judge was stopped'))
  }

  /** The disputes that are open, however long ago their jobs were posted. */
  async disputes(): Promise<Job[]> {
    await this.watch.look()
    return [...this.watch.jobs.values()].filter((j) => j.state === 'disputed')
  }

  /** Take every dispute as far as it goes right now. Work that has to be done again goes on after this returns. */
  async look(): Promise<void> {
    const open = await this.disputes()
    const ids = new Set(open.map((j) => j.id))
    for (const id of this.known.keys()) if (!ids.has(id)) this.known.delete(id)
    for (const id of this.failed.keys()) if (!ids.has(id)) this.failed.delete(id)
    const ready = open.filter((j) => !this.busy.has(j.id) && Date.now() >= (this.failed.get(j.id)?.until ?? 0))

    for (const job of ready.filter((j) => !this.known.has(j.id))) {
      await this.attempt(job, async () => {
        const found = await this.open(job)
        const checkable = 'payHost' in found || isCheckable(found)
        this.known.set(job.id, checkable ? found : 'a person')
        if (!checkable) this.log(`job ${job.id}: only a person can judge this (npm run judge -- show ${job.id})`)
      })
    }
    for (const job of ready) {
      const v = this.known.get(job.id)
      if (v && typeof v === 'object' && 'payHost' in v) await this.attempt(job, () => this.rule(job, v))
    }
    // The small ones first, so that nobody can hold the others up with a big one.
    const again = ready.flatMap((job) => {
      const d = this.known.get(job.id)
      return d && typeof d === 'object' && 'output' in d ? [{ job, d }] : []
    })
    again.sort((a, b) => effort(a.d) - effort(b.d))
    for (const { job, d } of again) {
      if (this.busy.size >= (this.opts.atOnce ?? 2)) break
      this.busy.add(job.id)
      void this.attempt(job, async () => {
        const verdict = await this.redo(d).catch((e: unknown) => {
          if ((this.failed.get(job.id)?.times ?? 0) >= 2) this.known.set(job.id, 'a person')
          throw e
        })
        this.known.set(job.id, verdict)
        await this.rule(job, verdict)
      }).finally(() => this.busy.delete(job.id))
    }
  }

  private async attempt(job: Job, work: () => Promise<void>): Promise<void> {
    try {
      await work()
      this.failed.delete(job.id)
    } catch (e) {
      const times = (this.failed.get(job.id)?.times ?? 0) + 1
      this.failed.set(job.id, { times, until: Date.now() + Math.min(600_000, 5000 * 2 ** (times - 1)) })
      this.log(`job ${job.id}: trying again later, as this failed: ${errText(e)}`)
    }
  }

  /** Give a verdict. */
  async rule(job: Job, { payHost, why }: Verdict): Promise<void> {
    const { market } = this.opts
    await market.send(this.caller, calls.judge(job.id, payHost))
    this.log(`job ${job.id}: ${payHost ? 'the host is paid' : 'the client has its money back'}, as ${why}`)
  }

  /**
   * Open a dispute: a verdict if one side has not kept to the rules, which
   * takes no look at the work, and otherwise what is in it. Throws if something
   * is not there, or is not what the market has a hash of.
   */
  async open(job: Job): Promise<Verdict | Dispute> {
    const { market, sealKeys } = this.opts
    const tag = market.tag(job.id)
    const [letter, sealedResult] = await Promise.all([market.paper(job.id, 'complaint'), market.paper(job.id, 'result')])
    if (!letter) throw new Error('the complaint is not there yet')
    if (!sealedResult) throw new Error('the result is not there yet')
    if (!job.result || !same(sha256(sealedResult), job.result)) throw new Error('that is not the result that was delivered')

    const complaint = sealKeys.map((k) => openComplaint(letter, tag, k)).find((c) => c !== undefined)
    if (!complaint) {
      // Not the client's fault if the market had another judge at that time.
      const rejectedAt = (job.dueAt ?? 0) - JUDGE_WITHIN
      if (rejectedAt < (await market.peopleSince())) throw new Error('the complaint was sealed for a key that the judge had before, which is not here')
      return { payHost: true, why: 'the complaint cannot be read' }
    }
    // Both have to be the ones the client put on chain when it posted the job, or it could complain about anything.
    if (!same(detailsHash(complaint.job), job.terms.details)) return { payHost: true, why: 'the complaint is about another job' }
    const reply = sealKeyWith(complaint.replySecret)
    if (!reply || !same(reply.publicKey, job.terms.replyKey)) return { payHost: true, why: 'the complaint does not open the result' }

    const result = openResult(sealedResult, tag, reply)
    if (!result) return { payHost: false, why: 'the result was not sealed for the client' }
    return { reason: complaint.reason, full: complaint.job, output: result.output }
  }

  /** Do the work again, and see who is right. */
  async redo({ full, output }: Dispute): Promise<Verdict> {
    const right = await runWork(full.work, { signal: AbortSignal.any([this.stopped.signal, AbortSignal.timeout(this.opts.workMs ?? 30 * 60_000)]) })
    return canonical(right) === canonical(output) ? { payHost: true, why: 'the result is right' } : { payHost: false, why: 'the result is wrong' }
  }
}

/** Whether doing the work again tells who is right. */
export const isCheckable = ({ full }: Dispute): boolean => full.work.kind === 'primes' || full.work.kind === 'hash'

/** Roughly how long work takes that can be done again, to compare. */
const effort = ({ full: { work } }: Dispute): number => (work.kind === 'primes' ? work.n / 100 : work.kind === 'hash' ? work.rounds : 0)
