type Task = () => Promise<void>

/**
 * On-chain writes from the relay account go one at a time (one sequence
 * number). Urgent ones (settling a channel the payer is closing, awarding an
 * auction someone waits for) go ahead of routine ones (host payouts), so they
 * never wait behind a backlog.
 */
export class TxQueue {
  private urgent: Task[] = []
  private normal: Task[] = []
  private running = false
  private waiters: (() => void)[] = []

  run<T>(fn: () => Promise<T>, urgent: boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      ;(urgent ? this.urgent : this.normal).push(() => fn().then(resolve, reject))
      void this.drain()
    })
  }

  /** Resolves once everything queued so far has been sent (or has failed). */
  idle(): Promise<void> {
    if (!this.running && this.urgent.length === 0 && this.normal.length === 0) return Promise.resolve()
    return new Promise((r) => this.waiters.push(r))
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    for (let t = this.urgent.shift() ?? this.normal.shift(); t; t = this.urgent.shift() ?? this.normal.shift()) await t()
    this.running = false
    for (const w of this.waiters.splice(0)) w()
  }
}
