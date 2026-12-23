import { sha256 } from '@noble/hashes/sha2.js'
import { openLetter, sealLetter } from './letter.ts'
import { utf8, type SealKey } from './seal.ts'

/** What the work is, and the letters about it (see letter.ts). */

/**
 * The work itself. The first three kinds are ones the demo hosts do by
 * themselves. `custom` is anything else: a text for a person or an agent.
 */
export type Work =
  | { kind: 'primes'; n: number }
  | { kind: 'hash'; input: string; rounds: number }
  | { kind: 'generate'; prompt: string; maxTokens: number }
  | { kind: 'custom'; text: string }

export type WorkKind = Work['kind']
export const WORK_KINDS: WorkKind[] = ['primes', 'hash', 'generate', 'custom']

export const WORK_LIMITS = {
  primesMax: 200_000_000,
  /** The judge does disputed work again on one core, so this is some minutes there. */
  hashRoundsMax: 500_000_000,
  textMax: 4096,
  maxTokensMax: 256,
}

/** What is wrong with it, or null if it is fine. */
export function workProblem(work: unknown): string | null {
  if (!work || typeof work !== 'object') return 'the work must be an object'
  const w = work as Record<string, unknown>
  const int = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi
  const text = (v: unknown, min: number) => typeof v === 'string' && v.length >= min && v.length <= WORK_LIMITS.textMax
  switch (w.kind) {
    case 'primes':
      return int(w.n, 2, WORK_LIMITS.primesMax) ? null : `primes.n must be a whole number from 2 to ${WORK_LIMITS.primesMax}`
    case 'hash':
      if (!text(w.input, 0)) return `hash.input must be a text of up to ${WORK_LIMITS.textMax} characters`
      return int(w.rounds, 1, WORK_LIMITS.hashRoundsMax) ? null : `hash.rounds must be a whole number from 1 to ${WORK_LIMITS.hashRoundsMax}`
    case 'generate':
      if (!text(w.prompt, 1)) return `generate.prompt must be a text of 1 to ${WORK_LIMITS.textMax} characters`
      return int(w.maxTokens, 1, WORK_LIMITS.maxTokensMax) ? null : `generate.maxTokens must be a whole number from 1 to ${WORK_LIMITS.maxTokensMax}`
    case 'custom':
      return text(w.text, 1) ? null : `custom.text must be a text of 1 to ${WORK_LIMITS.textMax} characters`
    default:
      return `the kind of work must be one of ${WORK_KINDS.join(', ')}`
  }
}

/** JSON with its keys in order, so that the same thing is always the same text. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value).filter(([, v]) => v !== undefined)
  return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
}

/** The full job as the client hands it over. */
export interface FullJob {
  work: Work
  /** 32 random bytes, hex. Without them a short job could be found from its hash by trying. */
  salt: string
}

/** What a job shows on chain of the full job (`terms.details`). Client, operator and winner can each check it. */
export function detailsHash({ work, salt }: FullJob): Uint8Array {
  return sha256(utf8(canonical({ v: 2, salt, work })))
}

/** A full job, if that is what it is. It was written by somebody else. */
function asFullJob(value: unknown): FullJob | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { work, salt } = value as FullJob
  return workProblem(work) === null && typeof salt === 'string' && /^[0-9a-f]{64}$/.test(salt) ? { work, salt } : undefined
}

function readJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? '')
  } catch {
    return undefined
  }
}

// ── The letters ──────────────────────────────────────────────────────────────

/** The first letter has no job number yet, so it goes by the client and the hash of the job. */
const newJob = (client: string, details: Uint8Array) => `job of ${client}: ${Buffer.from(details).toString('hex')}`

/** The full job, from the client to the operator. */
export const sealJob = (job: FullJob, client: string, operator: Uint8Array) => sealLetter(JSON.stringify(job), newJob(client, detailsHash(job)), operator)

export const openJob = (letter: Uint8Array, client: string, details: Uint8Array, operator: SealKey) => asFullJob(readJson(openLetter(letter, newJob(client, details), operator)))

/** The full job, from the operator to the winner. */
export const sealHandover = (job: FullJob, tag: Uint8Array, host: Uint8Array) => sealLetter(JSON.stringify(job), `handover ${Buffer.from(tag).toString('hex')}`, host)

export const openHandover = (letter: Uint8Array, tag: Uint8Array, host: SealKey) => asFullJob(readJson(openLetter(letter, `handover ${Buffer.from(tag).toString('hex')}`, host)))

/** The result, from the winner to the client. */
export const sealResult = (output: unknown, tag: Uint8Array, client: Uint8Array) => sealLetter(canonical(output), `result ${Buffer.from(tag).toString('hex')}`, client)

/** The result, or undefined if it does not open. (A result can itself be anything, so it comes wrapped.) */
export function openResult(letter: Uint8Array, tag: Uint8Array, client: SealKey): { output: unknown } | undefined {
  const text = openLetter(letter, `result ${Buffer.from(tag).toString('hex')}`, client)
  if (text === undefined) return undefined
  try {
    return { output: JSON.parse(text) }
  } catch {
    return { output: text }
  }
}

/** What the judge needs to decide. `replySecret` opens this one result: every job has a reply key of its own. */
export interface Complaint {
  reason: string
  job: FullJob
  replySecret: string
}

export const sealComplaint = (c: Complaint, tag: Uint8Array, judge: Uint8Array) => sealLetter(JSON.stringify(c), `complaint ${Buffer.from(tag).toString('hex')}`, judge)

/** The complaint, or undefined if it does not open or is not one. */
export function openComplaint(letter: Uint8Array, tag: Uint8Array, judge: SealKey): Complaint | undefined {
  const said = readJson(openLetter(letter, `complaint ${Buffer.from(tag).toString('hex')}`, judge))
  const { reason, job: about, replySecret } = (said ?? {}) as Partial<Record<keyof Complaint, unknown>>
  const job = asFullJob(about)
  return job && typeof reason === 'string' && typeof replySecret === 'string' ? { reason, job, replySecret } : undefined
}
