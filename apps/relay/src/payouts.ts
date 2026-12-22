import { TxRejectedError } from '../../../packages/core/src/index.ts'
import type { RelayChain } from './chain.ts'
import type { RelayStore, SavedDue } from './store.ts'
import { errText, withTimeout } from './util.ts'

/** Give up on a payout once the chain has refused it this often (about 45 minutes after the first refusal). */
const MAX_TRIES = 10

interface Due extends SavedDue {
  busy?: boolean
  retryAt?: number
}

const labelOf = (d: SavedDue) => (d.kind === 'pay' ? `pay host owner ${d.owner}` : `record job on host ${d.hostId}`)

/**
 * What the relay owes for finished jobs: recording each in the registry and
 * paying the host's owner. Neither may happen twice. So a transaction's hash
 * is written down before it is sent, and as long as nobody knows what became
 * of it, nothing is sent in its place.
 */
export class Payouts {
  private dues = new Map<string, Due>()

  constructor(
    private opts: {
      chain: Pick<RelayChain, 'recordJob' | 'payHost' | 'txOutcome'>
      /** Runs a transaction in the relay's queue. */
      send: (label: string, fn: () => Promise<string>) => Promise<string>
      store?: RelayStore
      log: (msg: string) => void
      lookupTimeoutMs: number
    },
  ) {}

  /** Pay something that was just written down with `RelayStore.saveDue`. */
  start(due: SavedDue): void {
    const d: Due = { ...due }
    this.dues.set(d.id, d)
    void this.work(d)
  }

  /** Take over what was still owed when the relay last stopped. `retry` then works through it. */
  resume(dues: SavedDue[]): void {
    for (const d of dues) this.dues.set(d.id, { ...d, tries: 0, gaveUp: undefined })
  }

  /** Try everything that has not gone through yet. Resolves once each has been tried. */
  async retry(): Promise<void> {
    const now = Date.now()
    await Promise.all([...this.dues.values()].filter((d) => (d.retryAt ?? 0) <= now).map((d) => this.work(d)))
  }

  /** Payouts still to be made. */
  get open(): number {
    return this.dues.size
  }

  private async work(due: Due): Promise<void> {
    if (due.busy) return
    due.busy = true
    try {
      if (due.sent && !(await this.hadNoEffect(due))) return
      await this.opts.send(labelOf(due), () => this.transact(due))
      await this.done(due)
    } catch (e) {
      await this.failed(due, e).catch((err) => this.opts.log(`  could not save a payout: ${errText(err)}`))
    } finally {
      due.busy = false
    }
  }

  private transact(due: Due): Promise<string> {
    const onSigned = async (tx: SavedDue['sent']) => {
      due.sent = tx
      await this.save(due) // if this fails, the transaction is not sent
    }
    const amount = BigInt(due.amount)
    return due.kind === 'pay'
      ? this.opts.chain.payHost(due.owner, amount, onSigned)
      : this.opts.chain.recordJob(due.hostId, due.seconds, amount, onSigned)
  }

  /** Look up the transaction that was sent for this. True if it had no effect, so another one is needed. */
  private async hadNoEffect(due: Due): Promise<boolean> {
    const tx = due.sent!
    const outcome = await withTimeout(this.opts.chain.txOutcome(tx), this.opts.lookupTimeoutMs, 'looking up a transaction')
    if (outcome === 'success') {
      await this.done(due)
      return false
    }
    if (outcome === 'pending') return false // it can still go through: look again later
    if (outcome === 'unknown') {
      await this.giveUp(due, `the RPC no longer knows what became of transaction ${tx.hash}. Look it up on an explorer: if it is not there, pay this by hand`)
      return false
    }
    due.sent = undefined
    return true
  }

  private async done(due: Due): Promise<void> {
    this.dues.delete(due.id)
    // If the file stays behind, the next start finds that its transaction went through.
    await this.opts.store?.forgetDue(due.id).catch((e) => this.opts.log(`  could not remove a paid payout: ${errText(e)}`))
  }

  private async failed(due: Due, e: unknown): Promise<void> {
    const refused = e instanceof TxRejectedError
    if (due.sent && !refused) return // it may have gone through: the next try looks it up first
    due.sent = undefined
    if (!refused) return // nothing was sent, for example because the RPC did not answer: not a try
    due.tries += 1
    if (due.tries >= MAX_TRIES) return this.giveUp(due, `refused ${due.tries} times, last with: ${errText(e)}`)
    due.retryAt = Date.now() + (due.tries - 1) * 60_000 // the next sweep, then a minute later each time
    await this.save(due)
  }

  private async giveUp(due: Due, why: string): Promise<void> {
    this.dues.delete(due.id)
    this.opts.log(`  gave up on "${labelOf(due)}" (${due.amount} stroops, job ${due.job}): ${why}`)
    await this.save({ ...due, gaveUp: why }) // the file stays for the operator, and is tried again after a restart
  }

  private async save(due: Due): Promise<void> {
    const { busy: _busy, retryAt: _retryAt, ...saved } = due
    await this.opts.store?.saveDue(saved)
  }
}
