import { sha256 } from '@noble/hashes/sha2.js'
import { LETTER_EXTRA, openLetter, openOwnLetter, sealLetter, sealOwnLetter } from './letter.ts'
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
  /** As JSON. A character can take several bytes, and what counts in the market is bytes. */
  bytesMax: 4860,
}

/** The most the market passes on from one party to another, in bytes, and the most a job may take up of that (as in the contract). */
export const MAX_PAPER = 8192
export const MAX_JOB = 5000

/** The most a result may take up, and what a client says against one, as JSON in bytes. With that, a complaint has room for any job. */
export const RESULT_BYTES = MAX_PAPER - LETTER_EXTRA
export const REASON_BYTES = 3000

const bytesOf = (value: unknown) => utf8(canonical(value)).length

/** What is wrong with it, or null if it is fine. */
export function workProblem(work: unknown): string | null {
  const wrong = workShapeProblem(work)
  if (wrong) return wrong
  const bytes = bytesOf(work)
  return bytes <= WORK_LIMITS.bytesMax ? null : `the work takes up ${bytes} bytes, and the market has room for ${WORK_LIMITS.bytesMax}. Put what is long behind a link`
}

/** All that there is to say about each kind. */
const FIELDS: Record<WorkKind, string[]> = { primes: ['n'], hash: ['input', 'rounds'], generate: ['prompt', 'maxTokens'], custom: ['text'] }

function workShapeProblem(work: unknown): string | null {
  if (!work || typeof work !== 'object') return 'the work must be an object'
  const w = work as Record<string, unknown>
  // Whoever does the work is shown these fields. In any other, a client could hide something for the judge to find.
  const fields = WORK_KINDS.includes(w.kind as WorkKind) ? FIELDS[w.kind as WorkKind] : undefined
  const more = fields && Object.keys(w).find((k) => k !== 'kind' && w[k] !== undefined && !fields.includes(k))
  if (more !== undefined) return `${w.kind} work has no "${more.slice(0, 40)}"`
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

/**
 * The full job, from the client to the operator. The client can open it again
 * with its own secret (`openOwnJob`): it needs the job to complain about a
 * result, and a copy that is only on its own machine can get lost.
 */
export const sealJob = (job: FullJob, client: string, operator: Uint8Array, secret: Uint8Array) => sealOwnLetter(canonical(job), newJob(client, detailsHash(job)), operator, secret)

export const openJob = (letter: Uint8Array, client: string, details: Uint8Array, operator: SealKey) => asFullJob(readJson(openLetter(letter, newJob(client, details), operator)))

export const openOwnJob = (letter: Uint8Array, client: string, details: Uint8Array, operator: Uint8Array, secret: Uint8Array) => asFullJob(readJson(openOwnLetter(letter, newJob(client, details), operator, secret)))

/** The full job, from the operator to the winner. */
export const sealHandover = (job: FullJob, tag: Uint8Array, host: Uint8Array) => sealLetter(canonical(job), handoverOf(tag), host)

export const openHandover = (letter: Uint8Array, tag: Uint8Array, host: SealKey) => readHandover(openLetter(letter, handoverOf(tag), host))

export const handoverOf = (tag: Uint8Array) => `handover ${Buffer.from(tag).toString('hex')}`
export const readHandover = (text: string | undefined): FullJob | undefined => asFullJob(readJson(text))

/** Why the market cannot pass this result on, or undefined if it can. */
export function resultProblem(output: unknown): string | undefined {
  const bytes = bytesOf(output)
  return bytes > RESULT_BYTES ? `the result takes up ${bytes} bytes, and the market has room for ${RESULT_BYTES}. Put it behind a link` : undefined
}

/** The result, from the winner to the client. */
export function sealResult(output: unknown, tag: Uint8Array, client: Uint8Array): Uint8Array {
  const problem = resultProblem(output)
  if (problem) throw new Error(problem)
  return sealLetter(canonical(output), `result ${Buffer.from(tag).toString('hex')}`, client)
}

/**
 * A result in the form that belongs to the work, whoever wrote it down: a
 * program hands in `{ n, primes }`, and a person or an agent may write "168".
 * Undefined if it cannot be a result of this work. Whether it is right is
 * another question.
 */
export function asResult(work: Work, said: unknown): unknown {
  const text = typeof said === 'string' ? said.trim() : undefined
  const from = text === undefined ? said : (readJson(text) ?? text)
  const o = (from && typeof from === 'object' ? from : {}) as Record<string, unknown>
  switch (work.kind) {
    case 'primes': {
      const primes = typeof from === 'number' ? from : o.primes
      return Number.isSafeInteger(primes) && (primes as number) >= 0 && (o.n ?? work.n) === work.n ? { n: work.n, primes } : undefined
    }
    case 'hash': {
      // Not `from`: a digest of nothing but digits is not a number.
      const digest = text !== undefined && isDigest(text) ? text : o.digest
      return isDigest(digest) && (o.rounds ?? work.rounds) === work.rounds ? { rounds: work.rounds, digest: digest.toLowerCase() } : undefined
    }
    case 'generate':
      if (typeof o.text === 'string') return typeof o.model === 'string' ? { model: o.model, text: o.text } : { text: o.text }
      return text ? { text } : undefined
    case 'custom':
      return said === undefined || said === null || text === '' ? undefined : said
  }
}

const isDigest = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v)

/** What a result of this kind of work has to look like, for whoever writes one down. */
export const RESULT_FORM: Record<WorkKind, string> = {
  primes: 'the number of primes and nothing else, for example 168',
  hash: 'the last hash and nothing else, as 64 hexadecimal digits',
  generate: 'the text that came out',
  custom: 'whatever the job asks for',
}

/**
 * How deep a result may be nested. A few thousand brackets fit into one, and a
 * client that has them set out on a page runs out of memory. It could then not
 * look at the result, and would pay for it when its time to do so is up.
 */
const RESULT_NESTING = 32

/** How many brackets are open at once in a text, not counting those inside quotes. */
function nesting(text: string): number {
  let [open, most] = [0, 0]
  for (const [c] of text.matchAll(/"(?:[^"\\]|\\.)*"|[[{\]}]/g)) {
    if (c === '[' || c === '{') most = Math.max(most, ++open)
    else if (c === ']' || c === '}') open--
  }
  return most
}

/** The result, or undefined if it does not open. One that is nested very deep comes as the text that it is. (A result can itself be anything, so it comes wrapped.) */
export function openResult(letter: Uint8Array, tag: Uint8Array, client: SealKey): { output: unknown } | undefined {
  const text = openLetter(letter, `result ${Buffer.from(tag).toString('hex')}`, client)
  if (text === undefined) return undefined
  if (nesting(text) > RESULT_NESTING) return { output: text }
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

export function sealComplaint({ reason, job, replySecret }: Complaint, tag: Uint8Array, judge: Uint8Array): Uint8Array {
  const bytes = bytesOf(reason)
  if (bytes > REASON_BYTES) throw new Error(`what you say against the result takes up ${bytes} bytes, and there is room for ${REASON_BYTES}`)
  return sealLetter(canonical({ reason, job, replySecret }), `complaint ${Buffer.from(tag).toString('hex')}`, judge)
}

/** The complaint, or undefined if it does not open or is not one. */
export function openComplaint(letter: Uint8Array, tag: Uint8Array, judge: SealKey): Complaint | undefined {
  const said = readJson(openLetter(letter, `complaint ${Buffer.from(tag).toString('hex')}`, judge))
  const { reason, job: about, replySecret } = (said ?? {}) as Partial<Record<keyof Complaint, unknown>>
  const job = asFullJob(about)
  return job && typeof reason === 'string' && typeof replySecret === 'string' ? { reason, job, replySecret } : undefined
}
