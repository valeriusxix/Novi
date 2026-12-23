import { Keypair } from '@stellar/stellar-sdk'
import { calls, canonical, detailsHash, KeyCaller, openComplaint, openResult, sealKeyFrom, sealKeyWith, type Job, type MarketContract, type SealKey } from '@market/core'
import { runWork } from '@market/runner'

export interface JudgeOptions {
  market: MarketContract
  key: Keypair
  pollMs?: number
  log?: (message: string) => void
}

export type Verdict = { payHost: boolean; why: string }

/** The judge's key that complaints are sealed for. */
export const judgeKeyFrom = (key: Keypair): SealKey => sealKeyFrom(key.rawSecretKey(), 'judge')

/**
 * A stand-in judge. When a client rejects a result it does the work again and
 * compares, which settles every job whose result can only be one thing. For
 * other kinds of work it says nothing, and the market splits the price once
 * the judge's time is up. A real market would have people here, or a vote.
 */
export class Judge {
  private readonly caller: KeyCaller
  private readonly sealKey: SealKey
  private readonly log: (message: string) => void
  private seen = new Set<number>()
  private timer?: NodeJS.Timeout

  constructor(private readonly opts: JudgeOptions) {
    this.caller = new KeyCaller(opts.key)
    this.sealKey = judgeKeyFrom(opts.key)
    this.log = opts.log ?? console.log
  }

  start(): void {
    const look = async () => {
      await this.look().catch((e) => this.log(`could not look at the market: ${e instanceof Error ? e.message : e}`))
      if (this.timer) this.timer = setTimeout(look, this.opts.pollMs ?? 5000)
    }
    this.timer = setTimeout(look, 0)
  }

  stop(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  async look(): Promise<void> {
    const { market } = this.opts
    for (const job of await market.recent(20)) {
      if (job.state !== 'disputed' || this.seen.has(job.id)) continue
      const verdict = await this.consider(job)
      if (verdict) await market.send(this.caller, calls.judge(job.id, verdict.payHost))
      this.seen.add(job.id)
      this.log(verdict ? `job ${job.id}: ${verdict.payHost ? 'the host is paid' : 'the client has its money back'}, as ${verdict.why}` : `job ${job.id}: not for this judge to decide`)
    }
  }

  /** Who is right, or undefined if that cannot be told by computing. */
  async consider(job: Job): Promise<Verdict | undefined> {
    const { market } = this.opts
    const tag = market.tag(job.id)
    const [letter, sealedResult] = await Promise.all([market.paper(job.id, 'complaint'), market.paper(job.id, 'result')])
    const complaint = letter && openComplaint(letter, tag, this.sealKey)
    if (!complaint) return { payHost: true, why: 'the complaint cannot be read' }
    // Both have to be the ones the client put on chain when it posted the job, or it could complain about anything.
    if (!Buffer.from(detailsHash(complaint.job)).equals(Buffer.from(job.terms.details))) return { payHost: true, why: 'the complaint is about another job' }
    const reply = sealKeyWith(complaint.replySecret)
    if (!reply || !Buffer.from(reply.publicKey).equals(Buffer.from(job.terms.replyKey))) return { payHost: true, why: 'the complaint does not open the result' }

    const result = sealedResult && openResult(sealedResult, tag, reply)
    if (!result) return { payHost: false, why: 'the result was not sealed for the client' }
    const { work } = complaint.job
    if (work.kind !== 'primes' && work.kind !== 'hash') return undefined
    const right = await runWork(work)
    return canonical(right) === canonical(result.output) ? { payHost: true, why: 'the result is right' } : { payHost: false, why: 'the result is wrong' }
  }
}
