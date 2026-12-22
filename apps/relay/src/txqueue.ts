interface TxTask {
  fn: () => Promise<string>
  resolve: (hash: string) => void
  reject: (e: unknown) => void
}

/**
 * On-chain writes from the relay account go one at a time (one sequence
 * number). Urgent ones (settling a channel the payer is closing) go ahead of
 * routine ones (host payouts), so a settle never waits behind a backlog.
 */
export class TxQueue {
  private urgent: TxTask[] = []
  private normal: TxTask[] = []
  private running = false
  private waiters: (() => void)[] = []

  run(fn: () => Promise<string>, urgent: boolean): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      ;(urgent ? this.urgent : this.normal).push({ fn, resolve, reject })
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
    for (let t = this.urgent.shift() ?? this.normal.shift(); t; t = this.urgent.shift() ?? this.normal.shift()) {
      try {
        t.resolve(await t.fn())
      } catch (e) {
        t.reject(e)
      }
    }
    this.running = false
    for (const w of this.waiters.splice(0)) w()
  }
}
