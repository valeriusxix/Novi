import { TxRejectedError } from '../../../packages/core/src/index.ts'
import type { RelayChain } from './chain.ts'
import type { RelayStore, SavedDue } from './store.ts'
import { errText, withTimeout } from './util.ts'

/** Give up on a payout once the chain has refused it this often (about 45 minutes after the first refusal). */
const MAX_TRIES = 10
/** Ledger times run a little behind the clock. */
const LEDGER_LAG_MS = 10_000

interface Due extends SavedDue {
  busy?: boolean
  retryAt?: number
}

/**
 * Finishes auctions on chain once their job is over: pays the host for the
 * seconds that ran or, if there is nothing to pay, says so. A winner that never
 * confirmed forfeits its stake.
 *
 * The contract finishes an auction once at most. So whatever happened to an
 * earlier transaction, looking at the auction and trying again is safe.
 */
export class Payouts {
  private dues = new Map<number, Due>()

  constructor(
    private opts: {
      chain: Pick<RelayChain, 'auction' | 'complete' | 'closeUnpaid' | 'forfeit'>
      /** Runs a transaction in the relay's queue. */
      send: (label: string, fn: () => Promise<string>) => Promise<string>
      store?: RelayStore
      log: (msg: string) => void
      lookupTimeoutMs: number
    },
  ) {}

  start(due: SavedDue): void {
    const d: Due = { ...due }
    this.dues.set(d.auction, d)
    void this.work(d)
  }

  /** Take over what was still owed when the relay last stopped. `retry` then works through it. */
  resume(dues: SavedDue[]): void {
    for (const d of dues) this.dues.set(d.auction, { ...d, tries: 0, gaveUp: undefined })
  }

  /** Try everything that has not gone through yet. Resolves once each has been tried. */
  async retry(): Promise<void> {
    const now = Date.now()
    await Promise.all([...this.dues.values()].filter((d) => (d.retryAt ?? 0) <= now).map((d) => this.work(d)))
  }

  has(auction: number): boolean {
    return this.dues.has(auction)
  }

  /** Auctions that are still to be finished. */
  get open(): number {
    return this.dues.size
  }

  private async work(due: Due): Promise<void> {
    if (due.busy) return
    due.busy = true
    try {
      if (await this.finish(due)) await this.done(due)
    } catch (e) {
      await this.failed(due, e).catch((err) => this.opts.log(`  could not save a payout: ${errText(err)}`))
    } finally {
      due.busy = false
    }
  }

  /** Do what the auction still needs. False if that has to wait. */
  private async finish(due: Due): Promise<boolean> {
    const { chain, send } = this.opts
    const { auction: id, seconds, hostId } = due
    const auction = await withTimeout(chain.auction(id), this.opts.lookupTimeoutMs, 'reading an auction')
    const { state } = auction
    if (state !== 'awarded' && state !== 'accepted') return true // finished before
    if (seconds > 0) await send(`pay host ${hostId} for ${seconds} s (auction ${id})`, () => chain.complete(id, seconds))
    else if (state === 'accepted') await send(`auction ${id} ends with nothing to pay`, () => chain.closeUnpaid(id))
    else {
      const late = auction.acceptBy! * 1000 + LEDGER_LAG_MS
      if (Date.now() < late) {
        due.retryAt = late
        return false
      }
      await send(`host ${hostId} did not confirm auction ${id} and forfeits its stake`, () => chain.forfeit(id))
    }
    return true
  }

  private async done(due: Due): Promise<void> {
    this.dues.delete(due.auction)
    // If the file stays behind, the next start finds that the auction is finished.
    await this.opts.store?.forgetDue(due.auction).catch((e) => this.opts.log(`  could not remove a paid payout: ${errText(e)}`))
  }

  private async failed(due: Due, e: unknown): Promise<void> {
    // Not a refusal: the RPC did not answer, or did not say what became of the transaction. The next try looks.
    if (!(e instanceof TxRejectedError)) return
    due.tries += 1
    if (due.tries < MAX_TRIES) {
      due.retryAt = Date.now() + (due.tries - 1) * 60_000 // the next sweep, then a minute later each time
      return this.save(due)
    }
    this.dues.delete(due.auction)
    const why = `refused ${due.tries} times, last with: ${errText(e)}`
    this.opts.log(`  gave up on auction ${due.auction} (${due.seconds} s owed to host ${due.hostId}): ${why}`)
    await this.save({ ...due, gaveUp: why }) // the file stays for the operator, and is tried again after a restart
  }

  private async save(due: Due): Promise<void> {
    const { busy: _busy, retryAt: _retryAt, ...saved } = due
    await this.opts.store?.saveDue(saved)
  }
}
