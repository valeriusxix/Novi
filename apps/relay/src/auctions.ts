import {
  auctionTag,
  openBid,
  type Auction,
  type AwardArgs,
  type Beacon,
  type SealKey,
} from '../../../packages/core/src/index.ts'
import type { Prover, Slot } from '../../../packages/prover/src/index.ts'
import type { AuctionTerms, RelayChain } from './chain.ts'
import { errText, withTimeout } from './util.ts'

/** Tries to award an auction, for when the chain refuses it (its view was behind) or does not answer. */
const TRIES = 4

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface AuctionsOptions {
  /** The market contract's id, which the commitments are bound to. */
  market: string
  passphrase: string
  chain: Pick<RelayChain, 'openAuction' | 'auction' | 'sealed' | 'award'>
  /** Opens boxes, together with the beacon. */
  sealKey: SealKey
  beacon: Pick<Beacon, 'signature'>
  prover: Pick<Prover, 'prove'>
  /** Seconds that bidding stays open. Default 20. */
  window?: number
}

/**
 * Holds the auctions: puts a job up, waits until the beacon opens the bids,
 * works out who won, and awards it with a proof.
 *
 * Until the beacon's round comes out nobody can read a bid, this relay
 * included. After that the relay knows all prices. It never writes one down
 * or logs it: what the chain shows is the outcome.
 */
export class Auctions {
  constructor(
    private opts: AuctionsOptions & {
      /** Runs a transaction in the relay's queue. */
      send: <T extends { hash: string }>(label: string, fn: () => Promise<T>) => Promise<T>
      /** Tell the hosts that an auction is open. */
      tell: (auction: number) => void
      log: (msg: string) => void
      chainTimeoutMs: number
    },
  ) {}

  /** Returns the auction once it has ended. It has no `winner` if nobody bid the maximum or less. */
  async hold(terms: Omit<AuctionTerms, 'window'>, onOpen: (auction: number) => void): Promise<Auction> {
    const { chain, send, beacon, log } = this.opts
    const { id } = await send(`open an auction for a ${terms.kind} job`, () => chain.openAuction({ ...terms, window: this.opts.window ?? 20 }))
    onOpen(id)
    this.opts.tell(id)
    const signature = await beacon.signature((await this.read(id)).round)
    for (let attempt = 1; ; attempt++) {
      try {
        const auction = await this.read(id)
        if (auction.state !== 'open') return auction // an earlier try went through after all
        const outcome = await this.clear(auction, signature)
        await send(`award auction ${id} (${auction.bids.length} bids)`, async () => ({ hash: await chain.award(id, outcome) }))
      } catch (e) {
        if (attempt >= TRIES) throw e
        log(`  auction ${id} is not awarded yet, trying again: ${errText(e)}`)
        await pause(1000 * attempt)
      }
    }
  }

  /** Open the bids and work out the outcome. */
  private async clear(auction: Auction, signature: string): Promise<AwardArgs> {
    const tag = auctionTag(this.opts.market, auction.id, this.opts.passphrase)
    const boxes = await Promise.all(auction.bids.map((b) => this.timed(this.opts.chain.sealed(auction.id, b.hostId), 'reading a bid')))
    const unreadable: AwardArgs['unreadable'] = []
    const slots: Slot[] = []
    for (const [slot, { hostId, commitment }] of auction.bids.entries()) {
      const box = boxes[slot]
      if (!box) throw new Error(`the box of bid ${slot + 1} is not on chain`)
      const res = openBid({ commitment, box }, { tag, hostId, round: auction.round }, this.opts.sealKey, signature)
      if ('opened' in res) slots.push({ hostId, opened: res.opened })
      else {
        slots.push({ hostId, unreadable: commitment })
        unreadable.push({ slot, ...res.evidence })
      }
      await pause(0) // each takes a moment of computing, and there may be payments to answer
    }
    if (unreadable.length === auction.bids.length) return { price: 0n, unreadable }
    return { ...(await this.opts.prover.prove({ tag, maxPrice: auction.maxPrice, slots })), unreadable }
  }

  /** Read an auction. One that was opened a moment ago may take the RPC a few seconds to know. */
  private async read(id: number): Promise<Auction> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.timed(this.opts.chain.auction(id), 'reading an auction')
      } catch (e) {
        if (attempt >= TRIES) throw e
        await pause(1000)
      }
    }
  }

  private timed<T>(p: Promise<T>, what: string): Promise<T> {
    return withTimeout(p, this.opts.chainTimeoutMs, what)
  }
}
