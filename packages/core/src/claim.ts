import { isSealKey, letterEvidence, openLetter, openWithEvidence, sealLetter } from './letter.ts'
import type { Job } from './market.ts'
import type { SealKey } from './seal.ts'
import { coreSecondsIn, summarize } from './summary.ts'
import { detailsHash, handoverOf, readHandover, type FullJob } from './work.ts'

/**
 * Handing a job back costs a host half its deposit, or anyone could win jobs
 * just to read them. But a host that was not handed the job it bid for has done
 * nothing wrong. It says so to the job's judge, who can look for itself: the
 * claim holds the secret that opens what the host was handed, with a proof that
 * it is the right one.
 */

/** Why a winner cannot be held to a job, as anyone can see who reads what it was handed. Undefined if it is the job that was posted. */
export function handoverProblem({ terms }: Pick<Job, 'terms'>, full: FullJob | undefined): string | undefined {
  if (!isSealKey(terms.replyKey)) return 'no result can be sealed for its client'
  if (!full) return 'what was handed over does not open, or is no job'
  if (!Buffer.from(detailsHash(full)).equals(Buffer.from(terms.details))) return 'it is not the job that was posted'
  if (full.work.kind !== terms.kind) return 'it is another kind of work than it said'
  const [said, is] = [coreSecondsIn(terms.summary), summarize(full.work).coreSeconds]
  if (said !== undefined && is !== undefined && is > said) return 'it is more work than it said'
  return undefined
}

const claimOf = (tag: Uint8Array, hostId: number) => `claim of host ${hostId} on ${Buffer.from(tag).toString('hex')}`
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const unhex = (v: unknown, bytes: number) => (typeof v === 'string' && new RegExp(`^[0-9a-f]{${2 * bytes}}$`).test(v) ? new Uint8Array(Buffer.from(v, 'hex')) : undefined)

/**
 * What a host says when it hands a job back that it should not have been
 * handed, sealed for the job's judge. `reason` is for what only a person can
 * judge, such as custom work that is nothing like its summary.
 */
export function sealClaim(job: Pick<Job, 'judgeKey'>, tag: Uint8Array, hostId: number, handover: Uint8Array | undefined, host: SealKey, reason = ''): Uint8Array {
  const evidence = handover && letterEvidence(handover, handoverOf(tag), host)
  const said = { reason: reason.slice(0, 1000), ...(evidence && { shared: hex(evidence.shared), proof: hex(evidence.proof) }) }
  return sealLetter(JSON.stringify(said), claimOf(tag, hostId), job.judgeKey)
}

/** What becomes of a claim, or what a person has to decide it by: the job is the one that was posted, and the host has another reason. */
export type ClaimFinding = { agree: boolean; why: string } | { reason: string; full: FullJob }

/** Look into a claim. `handover` is what the operator handed the host, as the market keeps it with the claim. */
export function openClaim(job: Pick<Job, 'terms'>, tag: Uint8Array, host: { id: number; boxKey: Uint8Array }, claim: { handover?: Uint8Array; sealed: Uint8Array }, judge: SealKey): ClaimFinding {
  // The operator can seal nothing for such a host, and has to hand over nothing.
  if (!isSealKey(host.boxKey)) return { agree: false, why: 'the host has a key that nothing can be sealed for' }
  const { handover, sealed } = claim
  // Nobody could open this, so there is nothing to show either.
  if (!handover || !isSealKey(handover.subarray(0, 32))) return { agree: true, why: 'the host was handed nothing that opens' }
  const { reason, shared, proof } = readClaim(openLetter(sealed, claimOf(tag, host.id), judge))
  const opened = shared && proof && openWithEvidence(handover, handoverOf(tag), host.boxKey, { shared, proof })
  if (!opened) return { agree: false, why: 'the host does not show what it was handed' }
  const full = readHandover(opened.text)
  const why = handoverProblem(job, full)
  if (why) return { agree: true, why }
  return reason ? { reason, full: full! } : { agree: false, why: 'the host was handed the job that was posted' }
}

function readClaim(text: string | undefined): { reason: string; shared?: Uint8Array; proof?: Uint8Array } {
  try {
    const said = JSON.parse(text ?? '') as Record<string, unknown>
    return { reason: typeof said.reason === 'string' ? said.reason.trim() : '', shared: unhex(said.shared, 32), proof: unhex(said.proof, 64) }
  } catch {
    return { reason: '' }
  }
}
