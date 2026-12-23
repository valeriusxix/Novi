import { type Keypair } from '@stellar/stellar-sdk'
import { auctionTag, BEACON, roundTime, sealBid, TESTNET, type Auction, type BeaconInfo, type JobSpec, type MarketContract } from '../../../packages/core/src/index.ts'
import { HostError } from './host.ts'

/** Leave an auction alone if bidding ends sooner than this: the bid would come too late. */
const LAST_CALL_MS = 4_000
/** How often to look whether an auction has been awarded. */
const LOOK_MS = 1_500
/** Stop looking this long after an auction should have been awarded. */
const GIVE_UP_MS = 5 * 60_000
/** A relay that has not paid for a job this long after its end gets no more bids until it has. */
const PAY_WITHIN_MS = 10 * 60_000
/** How often to look whether a job was paid. */
const PAID_LOOK_MS = 20_000

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Add to a set that forgets its oldest entries. */
function remember(set: Set<number>, id: number): void {
  set.add(id)
  if (set.size > 1000) set.delete(set.values().next().value!)
}

/** What the bidder uses of the market contract. */
export type BidderMarket = Pick<MarketContract, 'id' | 'auction' | 'auctionCount' | 'bid' | 'accept' | 'config' | 'hostByKey'>

export interface BidderOptions {
  key: Keypair
  market: BidderMarket
  /**
   * What a second of this work costs right now, in stroops, or undefined to
   * stay out. The winner is paid what the runner-up asked, so asking for more
   * than it costs can only lose a job that would have paid.
   */
  price: (kind: JobSpec['kind'], maxSeconds: number) => bigint | undefined
  beacon?: BeaconInfo
  log?: (msg: string) => void
}

/**
 * Bids in auctions on behalf of one host.
 *
 * Everything it acts on comes from the chain: the relay only says that an
 * auction is there. The price is sealed before it leaves this process.
 */
export class Bidder {
  /** Auctions this host has bid in or looked at, so that it does so once. */
  private seen = new Set<number>()
  /** Auctions this host has bid in and that are not over: each may turn into a job. */
  private hoping = new Set<number>()
  /** Auctions won, by id, whose job has not come yet. */
  private won = new Map<number, Auction>()
  /** Auctions whose job has come. */
  private claimed = new Set<number>()
  /** Auctions whose job ran, but that the relay has not paid for in time or in full. */
  private unpaid = new Set<number>()
  /** Transactions of this host's account go one at a time. */
  private queue: Promise<unknown> = Promise.resolve()
  private id?: Promise<number>
  private log: (msg: string) => void
  private beacon: BeaconInfo

  constructor(private opts: BidderOptions) {
    this.log = opts.log ?? console.log
    this.beacon = opts.beacon ?? BEACON
  }

  /** Jobs that may still come out of bids and wins. */
  get expecting(): number {
    return this.hoping.size + this.won.size
  }

  /** There is a new auction, somebody says. */
  hint(auction: number): void {
    if (!Number.isInteger(auction) || auction < 0 || this.seen.has(auction)) return
    remember(this.seen, auction)
    this.takePart(auction).catch((e) => this.log(`auction ${auction}: ${errText(e)}`))
  }

  /** Also look for new auctions on chain, so that this host does not depend on the relay's word. Returns a stop function. */
  watch(everyMs = 5_000): () => void {
    let next: number | undefined
    let stopped = false
    const look = async () => {
      while (!stopped) {
        try {
          const count = await this.opts.market.auctionCount()
          for (let id = next ?? count; id < count; id++) this.hint(id)
          next = count
        } catch {
          // the next look may work
        }
        await pause(everyMs)
      }
    }
    void look()
    return () => {
      stopped = true
    }
  }

  /**
   * A job ended after `seconds` of paid time. The relay holds the renter's money
   * for them, so see that it passes it on, and work for it no more if it does not.
   */
  async ranFor(id: number, seconds: number): Promise<void> {
    const due = Date.now() + PAY_WITHIN_MS
    for (;;) {
      await pause(PAID_LOOK_MS)
      const auction = await this.opts.market.auction(id).catch(() => undefined)
      if (auction?.state === 'paid' && auction.seconds >= seconds) {
        if (this.unpaid.delete(id)) this.log(`auction ${id}: paid after all`)
        return
      }
      const over = auction?.state === 'paid' || auction?.state === 'unpaid'
      if ((over || Date.now() > due) && !this.unpaid.has(id)) {
        this.unpaid.add(id)
        this.log(`auction ${id}: ran for ${seconds} s and was paid for ${over ? auction.seconds : 0}, so no more bids${over ? '' : ' until that is settled'}`)
      }
      if (over) return
    }
  }

  private async takePart(id: number): Promise<void> {
    const { market, key, price } = this.opts
    if (this.unpaid.size) return
    // The relay, and with it the key to seal for, can be replaced, so the settings are read each time.
    const [auction, config, hostId] = await Promise.all([this.find(id), market.config(), this.hostId()])
    const opensAt = roundTime(this.beacon, auction.round) * 1000
    if (auction.state !== 'open' || auction.closesAt * 1000 - Date.now() < LAST_CALL_MS) return
    if (opensAt < auction.closesAt * 1000) throw new Error('its bids would be open before bidding ends')
    const ask = price(auction.kind as JobSpec['kind'], auction.maxSeconds)
    if (ask === undefined || ask > auction.maxPrice) return
    const context = { tag: auctionTag(market.id, id, TESTNET.passphrase), hostId, round: auction.round }
    const sealed = sealBid(ask, context, { relay: config.sealKey, beacon: this.beacon })
    this.hoping.add(id)
    try {
      await this.send(() => market.bid(key, id, hostId, sealed))
      this.log(`auction ${id}: sent a sealed price`)
      const over = await this.outcome(id, opensAt)
      if (over?.winner !== hostId || over.state !== 'awarded') return
      this.log(`auction ${id}: won it`)
      if (!this.claimed.has(id)) this.expectJob(over)
    } finally {
      this.hoping.delete(id)
    }
    // Say on chain that this host does the job. If that is not there in time, it loses its stake.
    await this.send(() => market.accept(key, id))
  }

  /** Wait until an auction is awarded. Undefined if that takes too long. */
  private async outcome(id: number, opensAt: number): Promise<Auction | undefined> {
    await pause(opensAt - Date.now())
    while (Date.now() < opensAt + GIVE_UP_MS) {
      const auction = await this.opts.market.auction(id).catch(() => undefined)
      if (auction && auction.state !== 'open') return auction
      await pause(LOOK_MS)
    }
  }

  /** Keep room for the job of an auction that was won, for as long as the renter has to start it. */
  private expectJob(auction: Auction): void {
    this.won.set(auction.id, auction)
    setTimeout(() => this.won.delete(auction.id), Math.max(0, auction.acceptBy! * 1000 - Date.now())).unref()
  }

  /**
   * Check a job the relay sends against the auction it says it is from. The host
   * is paid by that auction, so it takes no other job, and none twice.
   */
  async claim(id: number, jobHash: string): Promise<void> {
    const hostId = await this.hostId()
    const auction = this.won.get(id) ?? (await this.find(id))
    if (this.claimed.has(id)) throw new HostError(409, 'the job of that auction has come already')
    if (auction.winner !== hostId || (auction.state !== 'awarded' && auction.state !== 'accepted')) throw new HostError(403, 'this host has not won that auction')
    if (auction.job !== jobHash) throw new HostError(400, 'that is not the job that was auctioned')
    // From here on it counts as running.
    this.won.delete(id)
    this.hoping.delete(id)
    remember(this.claimed, id)
  }

  /** One that was opened a moment ago may take the RPC a few seconds to know. */
  private async find(id: number): Promise<Auction> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.opts.market.auction(id)
      } catch (e) {
        if (attempt >= 4) throw e
        await pause(1000)
      }
    }
  }

  /** This host's id in the market. Read once, and again if that fails. */
  private hostId(): Promise<number> {
    this.id ??= this.opts.market
      .hostByKey(this.opts.key.publicKey())
      .then((host) => {
        if (!host) throw new Error('this host is not registered in the market')
        return host.id
      })
      .catch((e) => {
        this.id = undefined
        throw e
      })
    return this.id
  }

  private send<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }
}
