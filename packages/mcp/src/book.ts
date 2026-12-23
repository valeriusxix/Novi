import type { FullJob } from '@market/core'
import { readOwn, writeOwn } from './files.ts'

export interface Note {
  full: FullJob
  /** Stroops */
  budget: string
}

/**
 * What this agent remembers of the jobs it put out: the budget, and the full
 * job. A complaint needs that one. If this file gets lost, it can still be read
 * from the market, for as long as the job goes on.
 */
export class JobBook {
  private notes: Record<number, Note>

  constructor(private readonly file: string) {
    this.notes = readOwn(file) ?? {}
  }

  get(job: number): Note | undefined {
    return this.notes[job]
  }

  add(job: number, note: Note): void {
    this.notes[job] = note
    writeOwn(this.file, this.notes)
  }
}
