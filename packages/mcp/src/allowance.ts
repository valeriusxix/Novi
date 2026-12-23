import { stroopsToXlm } from '@market/core'
import { readOwn, writeOwn } from './files.ts'

/**
 * What the owner of an agent lets it lock in the market, in stroops. The sum
 * so far is kept in a file: apps start this server again and again, and that
 * must not give the agent a new allowance.
 */
export class Allowance {
  constructor(
    private readonly file: string,
    /** For one job, one deposit or one bond. */
    readonly atOnce: bigint,
    /** In all, since the file was made. */
    private readonly total: bigint,
  ) {}

  /** What has been locked so far. Read each time, as another server of the same agent may be running. */
  get locked(): bigint {
    return BigInt(readOwn<{ locked: string }>(this.file)?.locked ?? 0)
  }

  /** Do something that locks money, if the owner's limits allow it. */
  async within<T>(amount: bigint, what: string, work: () => Promise<T>): Promise<T> {
    const xlm = stroopsToXlm
    const { locked } = this
    if (amount > this.atOnce) throw new Error(`${what} is ${xlm(amount)} XLM, and the owner allows ${xlm(this.atOnce)} XLM at once`)
    if (locked + amount > this.total) throw new Error(`${what} is ${xlm(amount)} XLM, which would take the total past the ${xlm(this.total)} XLM the owner allows (${xlm(locked)} XLM so far). Only the owner can raise it`)
    // Counted before it is known to have worked: a call that fails halfway may have locked the money all the same.
    writeOwn(this.file, { locked: String(locked + amount) })
    return work()
  }
}
