import { sha256 } from '@noble/hashes/sha2.js'
import type { Keypair } from '@stellar/stellar-sdk'
import { asResult, calls, canonical, detailsHash, JobWatch, JUDGE_WITHIN, KeyCaller, openClaim, openComplaint, openResult, sealKeyWith, type ClaimFinding, type FullJob, type Job, type MarketContract, type SealKey } from '@market/core'
import { runWork } from '@market/runner'

export interface JudgeOptions {
  market: MarketContract
  /** The judge's account, which signs its verdicts. */
  key: Keypair
  /** What complaints and claims are sealed for: the key that is set in the market, and any it had before. */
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

/** A job that a host handed back, saying that this was not its fault. */
export interface HandedBack {
  job: Job
  hostId: number
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b))

/**
 * A stand-in judge. When a client rejects a result it does the work again and
 * compares, which settles every job whose result can only be one thing. Other
 * kinds of work need a person, who reads the dispute and rules with the
 * commands in main.ts. If nobody does in time, nobody gets the price.
 *
 * It also answers hosts that handed a job back because it was not the one that
 * was posted. What they were handed tells, so that takes a person only if the
 * host has another reason.
 *
 * It decides about the jobs that were posted while it was the market's judge,
 * and about no others.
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
  /** By job, or by job and host for one that was handed back. */
  private failed = new Map<string, { times: number; until: number }>()
  /** Hosts that wait for an answer which only a person can give, and until when it can be given (unix seconds). 0: it is too late already. */
  private left = new Map<string, number>()
  private timer?: NodeJS.Timeout
  private readonly stopped = new AbortController()

  constructor(private readonly opts: JudgeOptions) {
    this.caller = new KeyCaller(opts.key)
    this.log = opts.log ?? console.log
    // A job can be over while a host still waits for an answer about it.
    this.watch = new JobWatch(opts.market, undefined, (job) => this.waiting(job).length > 0)
  }

  /** The hosts that handed this job back and can still have an answer from us. */
  private waiting(job: Job): HandedBack[] {
    if (job.judge !== this.caller.address) return []
    const all = job.bids.filter((b) => b.claims).map(({ hostId }) => ({ job, hostId }))
    return all.filter((c) => (this.left.get(keyOf(c)) ?? Infinity) > Date.now() / 1000)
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

  /** The disputes that are open and the hosts that wait for an answer, however long ago their jobs were posted. */
  async open(): Promise<{ disputes: Job[]; claims: HandedBack[] }> {
    await this.watch.look()
    const jobs = [...this.watch.jobs.values()].filter((j) => j.judge === this.caller.address)
    return { disputes: jobs.filter((j) => j.state === 'disputed'), claims: jobs.flatMap((j) => this.waiting(j)) }
  }

  /** Take every dispute as far as it goes right now. Work that has to be done again goes on after this returns. */
  async look(): Promise<void> {
    const { disputes, claims } = await this.open()
    const ids = new Set(disputes.map((j) => j.id))
    for (const id of this.known.keys()) if (!ids.has(id)) this.known.delete(id)
    const about = new Set([...disputes.map((j) => String(j.id)), ...claims.map(keyOf)])
    for (const key of this.failed.keys()) if (!about.has(key)) this.failed.delete(key)
    const isTime = (key: string) => Date.now() >= (this.failed.get(key)?.until ?? 0)
    for (const claim of claims) if (!this.left.has(keyOf(claim)) && isTime(keyOf(claim))) await this.attempt(keyOf(claim), () => this.consider(claim))
    const ready = disputes.filter((j) => !this.busy.has(j.id) && isTime(String(j.id)))

    for (const job of ready.filter((j) => !this.known.has(j.id))) {
      await this.attempt(String(job.id), async () => {
        const found = await this.read(job)
        const checkable = 'payHost' in found || isCheckable(found)
        this.known.set(job.id, checkable ? found : 'a person')
        if (!checkable) this.log(`job ${job.id}: only a person can judge this (npm run judge -- show ${job.id})`)
      })
    }
    for (const job of ready) {
      const v = this.known.get(job.id)
      if (v && typeof v === 'object' && 'payHost' in v) await this.attempt(String(job.id), () => this.rule(job, v))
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
      void this.attempt(String(job.id), async () => {
        const verdict = await this.redo(d).catch((e: unknown) => {
          if ((this.failed.get(String(job.id))?.times ?? 0) >= 2) this.known.set(job.id, 'a person')
          throw e
        })
        this.known.set(job.id, verdict)
        await this.rule(job, verdict)
      }).finally(() => this.busy.delete(job.id))
    }
  }

  private async attempt(key: string, work: () => Promise<void>): Promise<void> {
    try {
      await work()
      this.failed.delete(key)
    } catch (e) {
      const times = (this.failed.get(key)?.times ?? 0) + 1
      this.failed.set(key, { times, until: Date.now() + Math.min(600_000, 5000 * 2 ** (times - 1)) })
      this.log(`job ${key.split('/')[0]}: trying again later, as this failed: ${errText(e)}`)
    }
  }

  /** Answer a host that handed a job back, if what it was handed tells who is right. */
  private async consider(claim: HandedBack): Promise<void> {
    const { job, hostId } = claim
    const said = await this.opts.market.claim(job.id, hostId)
    // It is only kept for a while. If it is not there after some time, it is no longer there.
    if (!said && (this.failed.get(keyOf(claim))?.times ?? 0) < 5) throw new Error(`what host ${hostId} says about handing it back is not there yet`)
    if (!said || Date.now() / 1000 > said.at + JUDGE_WITHIN) return void this.left.set(keyOf(claim), 0)
    const found = await this.readClaim(claim, said)
    if ('agree' in found) return this.answer(claim, found)
    this.left.set(keyOf(claim), said.at + JUDGE_WITHIN)
    this.log(`job ${job.id}: host ${hostId} handed it back, and only a person can judge why (npm run judge -- show ${job.id})`)
  }

  /** Open what a host says about a job that it handed back. */
  async readClaim({ job, hostId }: HandedBack, said?: Awaited<ReturnType<MarketContract['claim']>>): Promise<ClaimFinding> {
    const { market } = this.opts
    const [claim, host] = await Promise.all([said ?? market.claim(job.id, hostId), market.host(hostId)])
    if (!claim) throw new Error(`there is nothing from host ${hostId} about job ${job.id}`)
    return openClaim(job, market.tag(job.id), host, claim, this.keyFor(job))
  }

  /** Give the host back what handing the job back cost it, or not. */
  async answer({ job, hostId }: HandedBack, { agree, why }: { agree: boolean; why: string }): Promise<void> {
    await this.opts.market.send(this.caller, calls.answerClaim(job.id, hostId, agree))
    this.log(`job ${job.id}: host ${hostId} ${agree ? 'has back what handing it back cost' : 'does not have back what handing it back cost'}, as ${why}`)
  }

  /** The key that everybody seals for who has something to say about this job. */
  private keyFor(job: Job): SealKey {
    const key = this.opts.sealKeys.find((k) => same(k.publicKey, job.judgeKey))
    if (!key) throw new Error('what is said about this job is sealed for a key that the judge had then, which is not here')
    return key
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
  async read(job: Job): Promise<Verdict | Dispute> {
    const { market } = this.opts
    const key = this.keyFor(job)
    const tag = market.tag(job.id)
    const [letter, sealedResult] = await Promise.all([market.paper(job.id, 'complaint'), market.paper(job.id, 'result')])
    if (!letter) throw new Error('the complaint is not there yet')
    if (!sealedResult) throw new Error('the result is not there yet')
    if (!job.result || !same(sha256(sealedResult), job.result)) throw new Error('that is not the result that was delivered')

    const complaint = openComplaint(letter, tag, key)
    if (!complaint) return { payHost: true, why: 'the complaint cannot be read' }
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
    // What counts is what the result says. A person writes "168" where a program hands in more around it.
    const given = asResult(full.work, output)
    return given !== undefined && canonical(right) === canonical(given) ? { payHost: true, why: 'the result is right' } : { payHost: false, why: 'the result is wrong' }
  }
}

const keyOf = ({ job, hostId }: HandedBack) => `${job.id}/${hostId}`

/** Whether doing the work again tells who is right. */
export const isCheckable = ({ full }: Dispute): boolean => full.work.kind === 'primes' || full.work.kind === 'hash'

/** Roughly how long work takes that can be done again, to compare. */
const effort = ({ full: { work } }: Dispute): number => (work.kind === 'primes' ? work.n / 100 : work.kind === 'hash' ? work.rounds : 0)
