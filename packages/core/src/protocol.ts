import { Keypair } from '@stellar/stellar-sdk'
import { canonical, sha256 } from './receipts.ts'

/**
 * Wire protocol shared by the agent SDK, the relay and the hosts.
 *
 * Agent -> relay requests that touch a channel are signed with the channel's
 * commitment key. Relay -> host requests are signed with the relay key, and
 * host -> relay announcements with the host key. Every signed request carries
 * a `market-auth` header: `<G... key>.<unix ms>.<nonce>.<base64 sig>`, where
 * the nonce is random (base64url) and the signature covers
 * sha256("market-auth/2\n<recipient G... key>\n<METHOD>\n<path>\n<ms>\n<nonce>\n<sha256 hex of body>").
 * The recipient key ties a request to the one party it is for. Servers keep
 * the (signer, nonce) pairs they have accepted until they go stale
 * (`ReplayGuard`), so a captured request cannot be sent again.
 */

// ── Jobs ─────────────────────────────────────────────────────────────────────

/** The demo workloads a host can run. Real hosts would run containers. */
export type JobSpec =
  | { kind: 'primes'; n: number }
  | { kind: 'hash'; input: string; rounds: number }
  | { kind: 'generate'; prompt: string; maxTokens: number }

export const JOB_LIMITS = {
  primesMax: 200_000_000,
  hashRoundsMax: 2_000_000_000,
  inputMax: 4096,
  maxTokensMax: 256,
}

/** Returns an error message, or null if the spec is valid. */
export function validateJob(spec: unknown): string | null {
  if (!spec || typeof spec !== 'object') return 'job must be an object'
  const j = spec as Record<string, unknown>
  const int = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi
  switch (j.kind) {
    case 'primes':
      return int(j.n, 2, JOB_LIMITS.primesMax) ? null : `primes.n must be an integer from 2 to ${JOB_LIMITS.primesMax}`
    case 'hash':
      if (typeof j.input !== 'string' || j.input.length > JOB_LIMITS.inputMax) return 'hash.input must be a string of up to 4096 characters'
      return int(j.rounds, 1, JOB_LIMITS.hashRoundsMax) ? null : `hash.rounds must be an integer from 1 to ${JOB_LIMITS.hashRoundsMax}`
    case 'generate':
      if (typeof j.prompt !== 'string' || j.prompt.length === 0 || j.prompt.length > JOB_LIMITS.inputMax)
        return 'generate.prompt must be a non-empty string of up to 4096 characters'
      return int(j.maxTokens, 1, JOB_LIMITS.maxTokensMax) ? null : `generate.maxTokens must be an integer from 1 to ${JOB_LIMITS.maxTokensMax}`
    default:
      return 'job.kind must be primes, hash or generate'
  }
}

/** A new salt for a job's hash: 32 random bytes, as hex. */
export function newSalt(): string {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('hex')
}

export const isSalt = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)

/**
 * A job's salted hash, as its auction shows it on chain and its receipt has it.
 * It says nothing to anyone without the salt: a short job could otherwise be
 * found by trying. The renter makes the salt, and the winning host gets it with
 * the job, so both can check that this is the job that was auctioned.
 */
export function jobHash(spec: JobSpec, salt: string): string {
  return sha256(canonical({ v: 1, salt, spec })).toString('hex')
}

export function resultHash(output: unknown): string {
  return sha256(canonical(output)).toString('hex')
}

/** What a host signs when it returns a result. */
export function hostResultDigest(jobId: string, jobHashHex: string, resultHashHex: string): Buffer {
  return sha256(canonical({ v: 1, job: jobId, jobHash: jobHashHex, resultHash: resultHashHex }))
}

/**
 * bidding: its auction is on. pending: a host has won it, and it starts with the
 * first voucher. The last three are how it ended.
 */
export type JobState = 'bidding' | 'pending' | 'running' | 'done' | 'stopped' | 'failed'

/** What an agent asks the relay for. */
export interface JobOrder {
  channel: string
  spec: JobSpec
  /** For the job's hash (`newSalt`). */
  salt: string
  /** The most to pay per second, in stroops. It is public, and hosts price below it. */
  maxPricePerSec: string
  /** The longest the job may run. Public too. */
  maxSeconds: number
}

/** What the relay tells the agent about a job. */
export interface JobStatus {
  jobId: string
  state: JobState
  /** The job's auction in the market contract, once that is open. */
  auction?: number
  /** The host that won, and what it is paid per second. */
  hostId?: number
  pricePerSec?: string
  /** Seconds the agent has paid for so far. */
  paidSeconds: number
  /** Channel cumulative (stroops) the relay holds a signature for. */
  cumulative: string
  /** How many receipts the relay holds for the channel. An agent that has more can hand them back. */
  receipts?: number
  /** Milliseconds until the paid time runs out (negative once it has). */
  payDueInMs: number
  output?: unknown
  resultHash?: string
  stopReason?: string
  receipt?: import('./receipts.ts').SignedReceipt
}

// ── Vouchers in request bodies ───────────────────────────────────────────────

/**
 * Read a voucher from a request body: `amount` is stroops as a decimal string
 * and `sig` is 64 bytes of base64. Returns null for anything else, so a bad
 * body is the sender's mistake (400) and never an error deeper in.
 */
export function parseVoucher(v: { amount?: unknown; sig?: unknown }): { amount: bigint; sig: Buffer } | null {
  if (typeof v.amount !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(v.amount)) return null
  if (typeof v.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(v.sig)) return null
  return { amount: BigInt(v.amount), sig: Buffer.from(v.sig, 'base64') }
}

/** Most receipts a client may hand back to the relay in one request (they are checked one by one, and bodies are capped). */
export const RESTORE_BATCH = 50

// ── Signed requests ──────────────────────────────────────────────────────────

export const AUTH_HEADER = 'market-auth'
export const AUTH_MAX_SKEW_MS = 60_000

/**
 * What a request signature covers. `audience` is the G... key of the party
 * the request is for (the relay, or one host), so a request signed for one
 * party cannot be passed on to another.
 */
function authDigest(audience: string, method: string, path: string, ms: number, nonce: string, body: string): Buffer {
  return sha256(`market-auth/2\n${audience}\n${method.toUpperCase()}\n${path}\n${ms}\n${nonce}\n${sha256(body).toString('hex')}`)
}

/** Sign a request for `audience` (the recipient's G... key). */
export function signRequest(key: Keypair, audience: string, method: string, path: string, body: string, now = Date.now()): string {
  // base64url by hand: the browser Buffer polyfill has no 'base64url' encoding.
  const nonce = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(12)))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
  const sig = Buffer.from(key.sign(authDigest(audience, method, path, now, nonce, body))).toString('base64')
  return `${key.publicKey()}.${now}.${nonce}.${sig}`
}

/**
 * Splits a header into its parts without checking the signature. Only the
 * exact encodings `signRequest` produces are accepted (no leading zeros, no
 * other base64 spellings), so one request has one header.
 */
export function parseAuthHeader(header: string | undefined): { pub: string; ms: number; nonce: string; sig: string } | null {
  if (!header || header.length > 300) return null
  const parts = header.split('.')
  if (parts.length !== 4) return null
  const [pub, msStr, nonce, sig] = parts
  if (!/^G[A-Z2-7]{55}$/.test(pub)) return null
  if (!/^[1-9]\d{0,15}$/.test(msStr)) return null
  const ms = Number(msStr)
  if (!Number.isSafeInteger(ms) || String(ms) !== msStr) return null
  if (!/^[A-Za-z0-9_-]{16}$/.test(nonce)) return null
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig) || Buffer.from(sig, 'base64').toString('base64') !== sig) return null
  return { pub, ms, nonce, sig }
}

/** What is wrong with the time a request says it was signed at, or null if that is recent enough. */
export function clockProblem(ms: number, now = Date.now()): string | null {
  const off = ms - now
  if (Math.abs(off) <= AUTH_MAX_SKEW_MS) return null
  return `the request is dated ${Math.round(Math.abs(off) / 1000)} seconds in the ${off > 0 ? 'future' : 'past'}: check the clock of the machine that sent it`
}

/**
 * Remembers accepted requests until they are too old to pass the freshness
 * check anyway, so each signed request is accepted once. A request is known
 * by its signer's raw key and its nonce, which the signature covers, so a
 * re-encoded copy of a header is still the same request.
 */
export class ReplayGuard {
  private seen = new Map<string, number>()

  /** True the first time a (signer, nonce) pair is offered, false for a repeat. */
  accept(pub: string, nonce: string, now = Date.now()): boolean {
    for (const [k, exp] of this.seen) {
      if (exp > now) break // entries are stored in expiry order
      this.seen.delete(k)
    }
    let raw: string
    try {
      raw = Buffer.from(Keypair.fromPublicKey(pub).rawPublicKey()).toString('hex')
    } catch {
      return false
    }
    const id = `${raw}:${nonce}`
    if (this.seen.has(id)) return false
    // A header is fresh while |now - ms| <= skew, so it can never pass after now + 2 * skew.
    this.seen.set(id, now + 2 * AUTH_MAX_SKEW_MS)
    return true
  }

  get size(): number {
    return this.seen.size
  }
}

/**
 * Returns the signer's G... key if the header is a valid, fresh signature
 * over this request for `audience` (the verifier's own key), otherwise null.
 * With a `replay` guard, a request that was already accepted is refused.
 *
 * Anyone can make a key and sign with it, so a server that talks to strangers
 * should first decide whether the signer may do anything at all, and only then
 * hand the request to the guard: otherwise strangers decide how much it stores.
 */
export function verifyRequest(
  header: string | undefined,
  audience: string,
  method: string,
  path: string,
  body: string,
  opts: { now?: number; replay?: ReplayGuard } = {},
): string | null {
  const now = opts.now ?? Date.now()
  const h = parseAuthHeader(header)
  if (!h || clockProblem(h.ms, now)) return null
  try {
    if (!Keypair.fromPublicKey(h.pub).verify(authDigest(audience, method, path, h.ms, h.nonce, body), Buffer.from(h.sig, 'base64'))) return null
  } catch {
    return null
  }
  if (opts.replay && !opts.replay.accept(h.pub, h.nonce, now)) return null
  return h.pub
}
