import type { Keypair } from '@stellar/stellar-sdk'
import {
  asResult,
  BEACON,
  calls,
  handoverProblem,
  isSealKey,
  KeyCaller,
  openHandover,
  RESULT_FORM,
  sealClaim,
  sealKeyFrom,
  sealOffer,
  sealResult,
  type BeaconInfo,
  type Caller,
  type FullJob,
  type Job,
  type MarketContract,
  type MarketHost,
  type Offer,
  type SealedOffer,
  type SealKey,
  type SentTx,
} from '@market/core'
import { checkLeftOut, type LeftOut } from './audit.ts'

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface HostClientOptions {
  market: MarketContract
  /** The host's account: it signs bids and results, puts up deposits and is paid. */
  key: Keypair
  /** How its calls are sent. Default: its own transactions. */
  caller?: Caller
  beacon?: BeaconInfo
}

/** The side of the market that has compute to offer. */
export class HostClient {
  readonly market: MarketContract
  readonly key: Keypair
  readonly caller: Caller
  readonly boxKey: SealKey
  private beacon: BeaconInfo
  private known?: number

  constructor(opts: HostClientOptions) {
    this.market = opts.market
    this.key = opts.key
    this.caller = opts.caller ?? new KeyCaller(opts.key)
    this.beacon = opts.beacon ?? BEACON
    this.boxKey = sealKeyFrom(opts.key.rawSecretKey(), 'host')
  }

  /** This account's host, or undefined if it has not joined. */
  async me(): Promise<MarketHost | undefined> {
    const me = await this.market.hostOf(this.key.publicKey())
    this.known = me?.id
    return me
  }

  /** Join the market. This puts up the market's bond for new hosts (`MarketConfig.hostBond`), which comes back after the first good jobs. */
  async register(name: string, hardware: string): Promise<{ id: number; hash: string }> {
    const { hostBond } = await this.market.config(true)
    const sent = await this.market.send(this.caller, calls.register(this.key.publicKey(), this.boxKey.publicKey, name, hardware, hostBond))
    // The market is asked for the number. If the operator sent the call, `returnValue` is only what the operator says, and money that is paid in for a wrong number belongs to another host.
    for (let tries = 1; ; tries++) {
      const me = await this.me()
      if (me) return { id: me.id, hash: sent.hash }
      if (tries >= 5) throw new Error(`the market does not show this host yet (transaction ${sent.hash}). Look again in a moment, before you try to join once more`)
      await pause(2000)
    }
  }

  async id(): Promise<number> {
    const id = this.known ?? (await this.me())?.id
    if (id === undefined) throw new Error('this account has not joined the market as a host')
    return id
  }

  /** The bids that the operator left out of a job, and whether it had a reason (see audit.ts). */
  leftOut(job: Job): Promise<LeftOut[]> {
    return checkLeftOut(this.market, job, this.beacon)
  }

  /** Commit to an offer for a job and seal it. Refuses a job whose result nobody could deliver: its winner would lose the deposit. */
  async seal(job: Job, offer: Offer): Promise<SealedOffer> {
    if (!isSealKey(job.terms.replyKey)) throw new Error('no result can be sealed for the client of this job, so whoever wins it cannot deliver')
    const { sealKey } = await this.market.config(true)
    return sealOffer(offer, { tag: this.market.tag(job.id), who: await this.id(), round: job.round }, { operator: sealKey, beacon: this.beacon })
  }

  /** Bid for a job. The deposit is locked with it. Standing by means that you take over if the winner lets the job down. */
  async bid(job: Job, offer: Offer, standby = true): Promise<SentTx> {
    return this.market.send(this.caller, calls.bid(job, await this.id(), await this.seal(job, offer), standby))
  }

  /** The full job, for its winner, or what is wrong with it. Then it should be handed back, and the judge will see it the same way. */
  async open(job: Job): Promise<{ full: FullJob } | { problem: string }> {
    return this.read(job, await this.handed(job.id))
  }

  private read(job: Job, letter?: Uint8Array): { full: FullJob } | { problem: string } {
    const full = letter && openHandover(letter, this.market.tag(job.id), this.boxKey)
    const problem = handoverProblem(job, full)
    return problem ? { problem } : { full: full! }
  }

  /** The full job, or undefined if it is not what was posted. */
  async handover(job: Job): Promise<FullJob | undefined> {
    const found = await this.open(job)
    return 'full' in found ? found.full : undefined
  }

  /** What the operator handed over. If it is not there, an RPC may be a little behind, and handing the job back for that would cost half the deposit. */
  private async handed(job: number): Promise<Uint8Array | undefined> {
    for (let tries = 1; ; tries++) {
      const letter = await this.market.paper(job, 'handover')
      if (letter || tries >= 5) return letter
      await pause(2000)
    }
  }

  /** Hand in a result. One that cannot be a result of this kind of work is refused here, because it would lose the deposit. */
  async deliver(job: Job, output: unknown): Promise<SentTx> {
    // If the job cannot be read just now, the result goes in as it is: there is a deadline to meet.
    const found = this.read(job, await this.market.paper(job.id, 'handover').catch(() => undefined))
    const work = 'full' in found ? found.full.work : undefined
    const result = work ? asResult(work, output) : output
    if (work && result === undefined) throw new Error(`that cannot be the result of this job. It has to be ${RESULT_FORM[work.kind]}`)
    return this.market.send(this.caller, calls.deliver(job.id, sealResult(result, this.market.tag(job.id), job.terms.replyKey)))
  }

  /**
   * Give a job back right after winning it. The host has read it by now, so this
   * costs half its deposit and counts in its record. If it was not handed the
   * job that was posted, or gives another `reason` why it is not at fault, that
   * goes to the judge, who can undo it. Returns whether it did.
   */
  async handBack(id: number, reason?: string): Promise<SentTx & { claimed: boolean }> {
    const job = await this.market.job(id)
    const letter = await this.handed(id)
    const claimed = reason !== undefined || 'problem' in this.read(job, letter)
    const claim = claimed ? sealClaim(job, this.market.tag(id), await this.id(), letter, this.boxKey, reason) : undefined
    return { ...(await this.market.send(this.caller, calls.handBack(id, claim))), claimed }
  }

  async topUp(amount: bigint): Promise<SentTx> {
    return this.market.send(this.caller, calls.topUp(this.key.publicKey(), await this.id(), amount))
  }

  async withdraw(amount: bigint): Promise<SentTx> {
    return this.market.send(this.caller, calls.withdraw(await this.id(), amount))
  }
}
