import { hash, Keypair } from '@stellar/stellar-sdk'

/**
 * A spend receipt, signed by the relay after each job.
 *
 * The renter keeps these. Together with the on-chain anchor (a Merkle root the
 * relay writes to the market contract) they let an auditor check what the
 * renter's channel paid for, without anything about the renter or the job
 * contents being public. Only hashes of the job and the result appear here.
 */
export interface Receipt {
  v: 1
  /** The renter's one-way-channel contract (C...). */
  channel: string
  /** Random job id from the relay. */
  job: string
  /** The job's auction in the market contract, which shows the same host, price, seconds and job hash. */
  auction: number
  /** The market's id of the host that ran the job. */
  hostId: number
  /** Billed seconds. */
  seconds: number
  /** Stroops per second: the price the auction set. */
  pricePerSec: string
  /** Stroops charged for this job. */
  amount: string
  /** Channel cumulative (stroops) after this job: the commitment the relay holds. */
  cumulative: string
  /** Unix seconds. */
  startedAt: number
  endedAt: number
  /** The job's salted hash (`jobHash`), as in its auction. */
  jobHash: string
  /** sha256 hex of the output the host returned (of `null` when there is none). */
  resultHash: string
  /**
   * How the job ended: done (a result the host signed), stopped (payment
   * ran out) or failed (no valid result: the renter is not charged and the
   * host is not paid, so `seconds` and `amount` are 0, unless the payer closed
   * the channel meanwhile and the money had already moved).
   */
  outcome: 'done' | 'stopped' | 'failed'
}

export interface SignedReceipt {
  receipt: Receipt
  /** Relay signing key (G...). */
  signer: string
  /** base64 ed25519 signature over sha256(canonical(receipt)). */
  sig: string
}

/** Deterministic JSON: keys sorted, no whitespace. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`
}

export function sha256(data: string | Uint8Array): Buffer {
  return Buffer.from(hash(typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)))
}

export function receiptDigest(r: Receipt): Buffer {
  return sha256(canonical(r))
}

export function signReceipt(relay: Keypair, receipt: Receipt): SignedReceipt {
  return {
    receipt,
    signer: relay.publicKey(),
    sig: Buffer.from(relay.sign(receiptDigest(receipt))).toString('base64'),
  }
}

export function verifyReceipt(s: SignedReceipt, expectedSigner?: string): boolean {
  if (expectedSigner && s.signer !== expectedSigner) return false
  try {
    return Keypair.fromPublicKey(s.signer).verify(receiptDigest(s.receipt), Buffer.from(s.sig, 'base64'))
  } catch {
    return false
  }
}

// ── Reading receipts from outside ────────────────────────────────────────────

const STROOPS = /^(0|[1-9]\d{0,38})$/
const HASH = /^[0-9a-f]{64}$/

/**
 * What is wrong with a value that should be a signed receipt, or null if every
 * field has the right form. Receipts arrive from files and over the network,
 * and the code that adds them up expects numbers. The signature is not checked
 * here (`verifyReceipt` does that).
 */
export function receiptProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object') return 'not a receipt'
  const s = value as Record<string, unknown>
  if (!s.receipt || typeof s.receipt !== 'object') return 'no receipt inside'
  if (typeof s.signer !== 'string' || !/^G[A-Z2-7]{55}$/.test(s.signer)) return 'signer is not a G... key'
  if (typeof s.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(s.sig)) return 'sig is not a signature'
  const r = s.receipt as Record<string, unknown>
  const whole = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0
  if (r.v !== 1) return 'unknown receipt version'
  if (typeof r.channel !== 'string' || !/^C[A-Z2-7]{55}$/.test(r.channel)) return 'channel is not a C... id'
  if (typeof r.job !== 'string' || !/^[\w-]{1,100}$/.test(r.job)) return 'job is not a job id'
  for (const k of ['auction', 'hostId', 'seconds', 'startedAt', 'endedAt']) if (!whole(r[k])) return `${k} is not a whole number`
  for (const k of ['pricePerSec', 'amount', 'cumulative']) {
    if (typeof r[k] !== 'string' || !STROOPS.test(r[k])) return `${k} is not an amount in stroops`
  }
  for (const k of ['jobHash', 'resultHash']) if (typeof r[k] !== 'string' || !HASH.test(r[k])) return `${k} is not a sha256 hash`
  if (r.outcome !== 'done' && r.outcome !== 'stopped' && r.outcome !== 'failed') return 'unknown outcome'
  return null
}

/** Check that `value` is a list of signed receipts, by form. Throws naming the first bad one. */
export function parseReceiptList(value: unknown): SignedReceipt[] {
  if (!Array.isArray(value)) throw new Error('expected a list of receipts')
  value.forEach((v, i) => {
    const problem = receiptProblem(v)
    if (problem) throw new Error(`receipt ${i + 1}: ${problem}`)
  })
  return value as SignedReceipt[]
}

/**
 * The receipts that are added up and anchored, in that order: every one that
 * charged something, by running total. A failed job is not charged, so its
 * receipt (amount 0) stays with the renter and is not part of the sum. The
 * relay and every auditor pick and sort this way, so a file that was shuffled,
 * or that kept the failed jobs too, still hashes to the anchored root.
 */
export function chargedReceipts<T extends { receipt: Receipt }>(list: readonly T[]): T[] {
  const total = (s: T) => BigInt(s.receipt.cumulative)
  return list.filter((s) => s.receipt.amount !== '0').sort((a, b) => (total(a) < total(b) ? -1 : total(a) > total(b) ? 1 : 0))
}

// ── Merkle tree over receipts ────────────────────────────────────────────────
// leaf = sha256(0x00 || receiptDigest), node = sha256(0x01 || left || right).
// An odd node at the end of a level is carried up unchanged.

const LEAF = Buffer.from([0])
const NODE = Buffer.from([1])

export function leafHash(r: Receipt): Buffer {
  return sha256(Buffer.concat([LEAF, receiptDigest(r)]))
}

function nodeHash(a: Buffer, b: Buffer): Buffer {
  return sha256(Buffer.concat([NODE, a, b]))
}

export function merkleRoot(leaves: Buffer[]): Buffer {
  if (leaves.length === 0) return Buffer.alloc(32)
  let level = leaves
  while (level.length > 1) {
    const next: Buffer[] = []
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? nodeHash(level[i], level[i + 1]) : level[i])
    }
    level = next
  }
  return level[0]
}

/** Every level of the tree, leaves first and the root last, for drawing a proof. */
export function merkleLevels(leaves: Buffer[]): Buffer[][] {
  if (leaves.length === 0) return [[Buffer.alloc(32)]]
  const levels = [leaves]
  while (levels[levels.length - 1].length > 1) {
    const level = levels[levels.length - 1]
    const next: Buffer[] = []
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? nodeHash(level[i], level[i + 1]) : level[i])
    }
    levels.push(next)
  }
  return levels
}

export function receiptsRoot(receipts: Receipt[]): Buffer {
  return merkleRoot(receipts.map(leafHash))
}

export interface AuditResult {
  ok: boolean
  count: number
  total: bigint
  root: string
  problems: string[]
}

/** How many seconds more than its start and end times a receipt may bill. */
export const BILLED_TIME_SLACK_S = 3

/**
 * Everything an auditor can check offline: every signature is the relay's,
 * every receipt is for the same channel, cumulatives rise by exactly each
 * job's amount, and the receipts hash to `expectedRoot` (from the chain).
 * `count` and `total` are for the receipts that charged something.
 */
export function auditReceipts(
  signed: SignedReceipt[],
  opts: { relay: string; channel: string; expectedRoot?: string },
): AuditResult {
  const problems: string[] = []
  const malformed = signed.flatMap((s, i) => {
    const problem = receiptProblem(s)
    return problem ? [`receipt ${i + 1}: ${problem}`] : []
  })
  if (malformed.length > 0) return { ok: false, count: signed.length, total: 0n, root: '', problems: malformed }
  signed.forEach((s, i) => {
    const r = s.receipt
    if (!verifyReceipt(s, opts.relay)) problems.push(`receipt ${i + 1} (${r.job}): signature is not the relay's`)
    if (r.channel !== opts.channel) problems.push(`receipt ${i + 1} (${r.job}): different channel`)
    if (BigInt(r.seconds) * BigInt(r.pricePerSec) !== BigInt(r.amount))
      problems.push(`receipt ${i + 1} (${r.job}): amount is not seconds x price`)
    // Times are whole seconds, so allow a little for rounding and the network.
    if (r.seconds > r.endedAt - r.startedAt + BILLED_TIME_SLACK_S)
      problems.push(`receipt ${i + 1} (${r.job}): billed seconds are more than the time the job ran`)
  })
  const charged = chargedReceipts(signed)
  let last = 0n
  let total = 0n
  for (const { receipt: r } of charged) {
    if (BigInt(r.cumulative) !== last + BigInt(r.amount)) problems.push(`receipt for job ${r.job}: cumulative skips or repeats`)
    last = BigInt(r.cumulative)
    total += BigInt(r.amount)
  }
  const root = receiptsRoot(charged.map((s) => s.receipt)).toString('hex')
  if (opts.expectedRoot && opts.expectedRoot.toLowerCase() !== root)
    problems.push('receipts do not match the root anchored on chain')
  return { ok: problems.length === 0, count: charged.length, total, root, problems }
}
