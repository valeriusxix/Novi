import type { Keypair } from '@stellar/stellar-sdk'
import {
  BEACON,
  calls,
  detailsHash,
  isSealKey,
  KeyCaller,
  openHandover,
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

  /** Join the market. */
  async register(name: string, hardware: string): Promise<{ id: number; hash: string }> {
    const sent = await this.market.send(this.caller, calls.register(this.key.publicKey(), this.boxKey.publicKey, name, hardware))
    this.known = Number(sent.returnValue)
    return { id: this.known, hash: sent.hash }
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

  /** The full job, for its winner. Undefined if it does not open, is not the job that was posted or cannot be delivered, and then it should be handed back. */
  async handover(job: Job): Promise<FullJob | undefined> {
    if (!isSealKey(job.terms.replyKey)) return undefined
    const letter = await this.market.paper(job.id, 'handover')
    const full = letter && openHandover(letter, this.market.tag(job.id), this.boxKey)
    return full && Buffer.from(detailsHash(full)).equals(Buffer.from(job.terms.details)) ? full : undefined
  }

  deliver(job: Job, output: unknown): Promise<SentTx> {
    return this.market.send(this.caller, calls.deliver(job.id, sealResult(output, this.market.tag(job.id), job.terms.replyKey)))
  }

  /** Give a job back right after winning it, at no cost. */
  handBack(job: number): Promise<SentTx> {
    return this.market.send(this.caller, calls.handBack(job))
  }

  async topUp(amount: bigint): Promise<SentTx> {
    return this.market.send(this.caller, calls.topUp(this.key.publicKey(), await this.id(), amount))
  }

  async withdraw(amount: bigint): Promise<SentTx> {
    return this.market.send(this.caller, calls.withdraw(await this.id(), amount))
  }
}
