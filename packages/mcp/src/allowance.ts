import { stroopsToXlm } from '@market/core'

/** What the owner of an agent lets it lock in the market, in stroops. */
export class Allowance {
  private locked = 0n

  constructor(
    /** For one job or one deposit. */
    readonly atOnce: bigint,
    /** In all, for as long as this program runs. */
    private readonly total: bigint,
  ) {}

  /** Do something that locks money, if the owner's limits allow it. */
  async within<T>(amount: bigint, what: string, work: () => Promise<T>): Promise<T> {
    const xlm = stroopsToXlm
    if (amount > this.atOnce) throw new Error(`${what} is ${xlm(amount)} XLM, and the owner allows ${xlm(this.atOnce)} XLM at once`)
    if (this.locked + amount > this.total) throw new Error(`${what} is ${xlm(amount)} XLM, which would take the total past the ${xlm(this.total)} XLM the owner allows (${xlm(this.locked)} XLM so far)`)
    // Counted before it is known to have worked: a call that fails halfway may have locked the money all the same.
    this.locked += amount
    return work()
  }
}
