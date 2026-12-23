import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FullJob } from '@market/core'

export interface Note {
  full: FullJob
  /** Stroops */
  budget: string
}

/**
 * What this agent has to remember of the jobs it put out: the full job, which
 * nobody else could show to the judge, and the budget. Kept in a file that
 * only its owner can read.
 */
export class JobBook {
  private readonly file: string
  private notes: Record<number, Note>

  constructor(
    private readonly dir: string,
    market: string,
    account: string,
  ) {
    this.file = join(dir, `jobs-${market.slice(-8)}-${account.slice(-8)}.json`)
    this.notes = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as Record<number, Note>) : {}
  }

  get(job: number): Note | undefined {
    return this.notes[job]
  }

  add(job: number, note: Note): void {
    this.notes[job] = note
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    chmodSync(this.dir, 0o700)
    writeFileSync(`${this.file}.new`, JSON.stringify(this.notes), { mode: 0o600, flush: true })
    renameSync(`${this.file}.new`, this.file)
  }
}
