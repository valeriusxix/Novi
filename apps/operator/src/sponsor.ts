import { hkdfSync } from 'node:crypto'
import { Keypair } from '@stellar/stellar-sdk'
import { TxRejectedError, TxUnknownError, type SentTx } from '@market/core'
import { RequestError } from './util.ts'

/**
 * The accounts that pay other people's fees. An account can have one
 * transaction in a ledger, so there are several. They follow from one secret,
 * which is good for nothing else.
 */
export const sponsorsOf = (secret: Keypair, n: number): Keypair[] =>
  Array.from({ length: n }, (_, i) => Keypair.fromRawEd25519Seed(Buffer.from(hkdfSync('sha256', secret.rawSecretKey(), '', `market/sponsor/3/${i}`, 32))))

/** What sending one call may cost at most, in stroops. */
export const MAX_FEE = 20_000_000

export interface SponsorsOptions {
  accounts: Keypair[]
  /** The most to spend on fees in a day, in stroops. */
  feesPerDay: number
  /** Calls that may wait for each account. Default 3, so about three ledgers. */
  waitingEach?: number
}

/**
 * Sends other people's calls, several at a time, and keeps what that costs
 * within a daily budget.
 *
 * Some calls cannot wait: a result that comes too late costs its host the
 * deposit. Those go first, may wait in a longer line, and can use the last
 * fifth of the day's budget. Whoever finds the line full is told at once, and
 * can send the call from an account of their own instead.
 */
export class Sponsors {
  private readonly free: Keypair[]
  private readonly line: { urgent: ((k: Keypair) => void)[]; other: ((k: Keypair) => void)[] } = { urgent: [], other: [] }
  private day = 0
  private spent = 0

  constructor(private readonly opts: SponsorsOptions) {
    this.free = [...opts.accounts]
  }

  get addresses(): string[] {
    return this.opts.accounts.map((k) => k.publicKey())
  }

  /** Stroops spent on fees since midnight (UTC). */
  spentToday(): number {
    const day = Math.floor(Date.now() / 86_400_000)
    if (day !== this.day) [this.day, this.spent] = [day, 0]
    return this.spent
  }

  async send(urgent: boolean, work: (payer: Keypair) => Promise<SentTx>): Promise<SentTx> {
    const { feesPerDay } = this.opts
    if (this.spentToday() >= (urgent ? feesPerDay : feesPerDay * 0.8)) throw new RequestError(503, 'the fees for today are used up. Send the call from an account of your own')
    const payer = await this.take(urgent)
    try {
      const sent = await work(payer)
      this.spent += sent.fee ?? 0
      return sent
    } catch (e) {
      if (e instanceof TxRejectedError) this.spent += e.fee ?? 0
      // It may still go through, so count the most it can cost.
      if (e instanceof TxUnknownError) this.spent += MAX_FEE
      throw e
    } finally {
      this.give(payer)
    }
  }

  private take(urgent: boolean): Promise<Keypair> {
    const payer = this.free.pop()
    if (payer) return Promise.resolve(payer)
    const line = urgent ? this.line.urgent : this.line.other
    const room = this.opts.accounts.length * (this.opts.waitingEach ?? 3) * (urgent ? 3 : 1)
    if (line.length >= room) throw new RequestError(503, 'too many calls are waiting. Try again in a moment, or send the call from an account of your own')
    return new Promise((resolve) => line.push(resolve))
  }

  private give(payer: Keypair): void {
    const next = this.line.urgent.shift() ?? this.line.other.shift()
    if (next) next(payer)
    else this.free.push(payer)
  }
}
