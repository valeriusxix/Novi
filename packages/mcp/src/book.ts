import type { FullJob } from '@market/core'
import { readOwn, writeOwn } from './files.ts'

export interface Note {
  full: FullJob
  /** Stroops */
  budget: string
}

/**
 * What this agent has to remember of the jobs it put out: the full job, which
 * nobody else could show to the judge, and the budget.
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
