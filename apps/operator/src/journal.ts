import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { TxRef } from '@market/core'

/** A payment on its way into the market: what is needed to give it back if this program stops halfway. */
export interface Taking {
  payer: string
  /** Stroops */
  amount: string
  tx: TxRef
}

/**
 * Payments that have been sent to the market and not been put to use there
 * yet. Kept in a file, if there is a place for one, so that a crash between
 * the two steps cannot leave somebody's money lying in the contract.
 */
export class Journal {
  private takings: Taking[]

  constructor(private readonly file?: string) {
    this.takings = file ? read(file) : []
  }

  get all(): readonly Taking[] {
    return this.takings
  }

  add(t: Taking): void {
    this.write([...this.takings, t])
  }

  done(tx: string): void {
    if (this.takings.some((t) => t.tx.hash === tx)) this.write(this.takings.filter((t) => t.tx.hash !== tx))
  }

  private write(takings: Taking[]): void {
    this.takings = takings
    if (!this.file) return
    // Written next to it and then put in its place, so that a crash cannot leave half a file.
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(`${this.file}.new`, JSON.stringify(takings), { flush: true })
    renameSync(`${this.file}.new`, this.file)
  }
}

function read(file: string): Taking[] {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  return JSON.parse(text) as Taking[]
}
