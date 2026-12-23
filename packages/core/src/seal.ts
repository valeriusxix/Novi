import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { bls12_381 as bls } from '@noble/curves/bls12-381.js'
import { ristretto255 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { poseidon4 } from 'poseidon-lite/poseidon4'
import { roundPoint, type BeaconInfo } from './beacon.ts'

/**
 * Sealed offers.
 *
 * A bid is a commitment to an offer (a price, and the time it takes), and a box
 * with the offer in it. The box is locked twice, and opening it takes both keys:
 *
 * - the beacon's signature for a round just after bidding ends. Until then
 *   nobody can open it, the operator included, so nobody can bid on what they
 *   saw or tell a friend what to beat;
 * - a secret only the operator shares with that box. The beacon's signature is
 *   public, so without this second lock everyone could read every offer
 *   afterwards. With it, only the operator can, and what it proves about the
 *   offers (zk/circuit) does not show the losing ones.
 *
 * The client's budget is sealed in the same way, as an offer without a time.
 *
 * In more detail: `t` and `e` are random. The first secret is the pairing
 * e(H(round), beacon key)^t, which the beacon's signature gives back as
 * e(signature, t*G2) (identity-based encryption, as in drand's tlock). The
 * second is Diffie-Hellman on ristretto255, e*X for the operator's key X. A key
 * from both encrypts the offer and the salt with ChaCha20-Poly1305.
 *
 * The box is signed with `e`, over the whole bid. That matters when a box cannot
 * be opened: the operator then publishes the secret it shares with it, so that
 * everyone can see for themselves. Somebody who copied the e*B of another host's
 * box into a broken one of their own would get that host's secret published. But
 * they do not know `e`, so their box is refused for its signature, and no secret
 * has to be shown.
 *
 *   box: t*G2 (96) | e*B (32) | encrypted price, time and salt (59) | signature (64)
 */
export const BOX_BYTES = 251
const SIGNED = 187 // all but the signature

const { Point } = ristretto255
const L = Point.Fn
type RistrettoPoint = InstanceType<typeof Point>

/** The number field that commitments and proofs live in (BN254's). */
export const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
export const MAX_PRICE = (1n << 64n) - 1n

export const MAX_TIME = 0xffff_ffff
/** Stands where a bid has its host's id, for the client's budget. */
export const CLIENT = 0xffff_ffff

/** What something is sealed for. A bid is good for one host and one job only. */
export interface SealContext {
  /** The job's tag (`jobTag`), or for a budget `budgetTag`. */
  tag: Uint8Array
  /** The host's id, or `CLIENT`. */
  who: number
  /** The beacon round that opens it. */
  round: bigint
}

/** The whole job for this price, within this many seconds. */
export interface Offer {
  price: bigint
  time: number
}

export interface OpenedOffer extends Offer {
  salt: Uint8Array
}

export interface SealedOffer {
  commitment: Uint8Array
  box: Uint8Array
}

/** The operator's published reason for leaving a bid out. */
export interface Evidence {
  /** The secret it shares with the box, or zeros if the box is not signed properly (which anyone can see). */
  shared: Uint8Array
  /** That `shared` is the right one. */
  proof: Uint8Array
}

export const utf8 = (s: string) => new TextEncoder().encode(s)

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export function numberBytes(n: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size)
  for (let i = size - 1; i >= 0; i--, n >>= 8n) out[i] = Number(n & 0xffn)
  if (n !== 0n) throw new Error('number is too large')
  return out
}

const toNumber = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n)

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

export const randomBytes = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n))

/** A number below `order`, from twice as many bits, so that all are as good as equally likely. */
const wide = (bytes: Uint8Array, order: bigint) => toNumber(bytes) % order

function randomScalar(order: bigint): bigint {
  const n = wide(randomBytes(64), order)
  return n === 0n ? randomScalar(order) : n
}

/** Hash to a ristretto255 scalar. Every part is preceded by its length, so parts cannot run into each other. */
function challenge(domain: string, ...parts: Uint8Array[]): bigint {
  const framed = [utf8(domain), ...parts].flatMap((p) => [numberBytes(BigInt(p.length), 4), p])
  return wide(sha512(concat(...framed)), L.ORDER)
}

const NO_TAG = new Uint8Array(32)

/** `Poseidon(tag, host id, offer, salt)`, as in zk/circuit. A budget has no tag in its commitment, only in its box. */
export function commitTo(ctx: Pick<SealContext, 'tag' | 'who'>, { price, time, salt }: OpenedOffer): Uint8Array {
  const tag = ctx.who === CLIENT ? NO_TAG : ctx.tag
  return numberBytes(poseidon4([toNumber(tag), BigInt(ctx.who), price | (BigInt(time) << 64n), toNumber(salt)]), 32)
}

// ── Keys that things are sealed for ─────────────────────────────────────────

export interface SealKey {
  secret: bigint
  /** What others seal for. The operator's and the judge's are in the market's config, a host's in its entry, a client's in its job. */
  publicKey: Uint8Array
}

/** A seal key made from another secret (an account's), so there is one secret to keep and not two. `use` keeps keys for different uses apart. */
export function sealKeyFrom(secret: Uint8Array, use = 'account'): SealKey {
  const n = wide(hkdf(sha256, secret, undefined, utf8(`market/seal-key/2/${use}`), 64), L.ORDER)
  if (n === 0n) throw new Error('unusable secret')
  return { secret: n, publicKey: Point.BASE.multiply(n).toBytes() }
}

/** The key with this secret (hex), or undefined if there is none. For opening something that its reader has handed on. */
export function sealKeyWith(secret: string): SealKey | undefined {
  const n = /^[0-9a-f]{1,64}$/.test(secret) ? BigInt(`0x${secret}`) : 0n
  return n > 0n && n < L.ORDER ? { secret: n, publicKey: Point.BASE.multiply(n).toBytes() } : undefined
}

// ── Sealing ──────────────────────────────────────────────────────────────────

function boxKey(ctx: SealContext, u: Uint8Array, e: Uint8Array, beaconSecret: Uint8Array, shared: Uint8Array): Uint8Array {
  const info = concat(utf8('market/offer/2'), ctx.tag, numberBytes(BigInt(ctx.who), 4), numberBytes(ctx.round, 8), u, e)
  return hkdf(sha256, concat(beaconSecret, shared), undefined, info, 32)
}

// Each key encrypts one box, so the nonce can be fixed.
const NONCE = new Uint8Array(12)

const gt = (x: ReturnType<typeof bls.pairing>) => bls.fields.Fp12.toBytes(x)

function signedPart(ctx: SealContext, commitment: Uint8Array, box: Uint8Array): Uint8Array[] {
  return [ctx.tag, numberBytes(BigInt(ctx.who), 4), numberBytes(ctx.round, 8), commitment, box.subarray(0, SIGNED)]
}

/** Commit to an offer and seal it. */
export function sealOffer({ price, time }: Offer, ctx: SealContext, to: { operator: Uint8Array; beacon: Pick<BeaconInfo, 'publicKey'> }): SealedOffer {
  if (price < 0n || price > MAX_PRICE) throw new Error('the price does not fit')
  if (!Number.isInteger(time) || time < 0 || time > MAX_TIME) throw new Error('the time does not fit')
  const salt = randomBytes(31)
  const commitment = commitTo(ctx, { price, time, salt })

  const t = randomScalar(bls.fields.Fr.ORDER)
  const u = bls.G2.Point.BASE.multiply(t).toBytes()
  const beaconSecret = gt(bls.pairing(roundPoint(ctx.round).multiply(t), bls.G2.Point.fromHex(to.beacon.publicKey)))
  const e = randomScalar(L.ORDER)
  const eB = Point.BASE.multiply(e).toBytes()
  const shared = Point.fromBytes(to.operator).multiply(e).toBytes()
  const inside = chacha20poly1305(boxKey(ctx, u, eB, beaconSecret, shared), NONCE).encrypt(concat(numberBytes(price, 8), numberBytes(BigInt(time), 4), salt))
  const unsigned = concat(u, eB, inside)

  const k = randomScalar(L.ORDER)
  const r = Point.BASE.multiply(k).toBytes()
  const c = challenge('market/offer-signature/2', r, ...signedPart(ctx, commitment, unsigned))
  return { commitment, box: concat(unsigned, r, L.toBytes(L.create(k + c * e))) }
}

function readPoint(bytes: Uint8Array): RistrettoPoint | undefined {
  try {
    const p = Point.fromBytes(bytes)
    return p.is0() ? undefined : p
  } catch {
    return undefined
  }
}

function readScalar(bytes: Uint8Array): bigint | undefined {
  try {
    return L.fromBytes(bytes)
  } catch {
    return undefined
  }
}

/** Whether whoever made this box knew its own secret, and made it for this bid. Anyone can check. */
export function isSignedProperly({ commitment, box }: SealedOffer, ctx: SealContext): boolean {
  if (box.length !== BOX_BYTES) return false
  const [eB, r, s] = [readPoint(box.subarray(96, 128)), readPoint(box.subarray(SIGNED, SIGNED + 32)), readScalar(box.subarray(SIGNED + 32))]
  if (!eB || !r || s === undefined) return false
  const c = challenge('market/offer-signature/2', r.toBytes(), ...signedPart(ctx, commitment, box))
  return Point.BASE.multiplyUnsafe(s).equals(r.add(eB.multiplyUnsafe(c)))
}

/** Open a box with both secrets. Undefined unless it holds what was committed to. */
function openWith({ commitment, box }: SealedOffer, ctx: SealContext, beaconSignature: string, shared: Uint8Array): OpenedOffer | undefined {
  try {
    const u = box.subarray(0, 96)
    const point = bls.G2.Point.fromBytes(u)
    point.assertValidity()
    const beaconSecret = gt(bls.pairing(bls.G1.Point.fromHex(beaconSignature), point))
    const inside = chacha20poly1305(boxKey(ctx, u, box.subarray(96, 128), beaconSecret, shared), NONCE).decrypt(box.subarray(128, SIGNED))
    const offer = { price: toNumber(inside.subarray(0, 8)), time: Number(toNumber(inside.subarray(8, 12))), salt: inside.slice(12) }
    return equal(commitTo(ctx, offer), commitment) ? offer : undefined
  } catch {
    return undefined
  }
}

/** Open an offer. The operator can, once the beacon's round is out. If it cannot be opened, this returns the evidence for that. */
export function openOffer(bid: SealedOffer, ctx: SealContext, operator: SealKey, beaconSignature: string): { opened: OpenedOffer } | { evidence: Evidence } {
  if (!isSignedProperly(bid, ctx)) return { evidence: { shared: new Uint8Array(32), proof: new Uint8Array(64) } }
  const eB = Point.fromBytes(bid.box.subarray(96, 128))
  const shared = eB.multiply(operator.secret).toBytes()
  const opened = openWith(bid, ctx, beaconSignature, shared)
  if (opened) return { opened }
  return { evidence: proveShared(OUT, bidOf(ctx), operator, eB.toBytes())! }
}

const OUT = 'market/evidence/2'
const bidOf = (ctx: SealContext) => [ctx.tag, numberBytes(BigInt(ctx.who), 4)]

/**
 * The secret that a key shares with somebody's `eB`, and a proof that it is the
 * right one: the same number x is behind X = x*B and shared = x*eB
 * (Chaum-Pedersen). It says nothing else about the key. Undefined if `eB` is no
 * key, and then nobody shares anything with it.
 */
export function proveShared(use: string, about: Uint8Array[], key: SealKey, eB: Uint8Array): Evidence | undefined {
  const point = readPoint(eB)
  if (!point) return undefined
  const shared = point.multiply(key.secret).toBytes()
  const k = randomScalar(L.ORDER)
  const c = challenge(use, ...about, key.publicKey, eB, shared, Point.BASE.multiply(k).toBytes(), point.multiply(k).toBytes())
  return { shared, proof: concat(L.toBytes(c), L.toBytes(L.create(k + c * key.secret))) }
}

/** Whether that is the secret which the key `x` shares with `eB`. */
export function isShared(use: string, about: Uint8Array[], publicKey: Uint8Array, eB: Uint8Array, { shared, proof }: Evidence): boolean {
  const [x, e, d, c, s] = [readPoint(publicKey), readPoint(eB), readPoint(shared), readScalar(proof.subarray(0, 32)), readScalar(proof.subarray(32))]
  if (!x || !e || !d || c === undefined || s === undefined) return false
  const a = Point.BASE.multiplyUnsafe(s).subtract(x.multiplyUnsafe(c))
  const b = e.multiplyUnsafe(s).subtract(d.multiplyUnsafe(c))
  return challenge(use, ...about, publicKey, eB, shared, a.toBytes(), b.toBytes()) === c
}

/**
 * Check the operator's evidence that a bid could not be opened. Anyone can: it
 * takes what is on chain and the beacon's public signature. False means the
 * operator left out a bid that was good.
 */
export function checkEvidence(bid: SealedOffer, ctx: SealContext, operatorKey: Uint8Array, beaconSignature: string, evidence: Evidence): boolean {
  if (!isSignedProperly(bid, ctx)) return true
  if (!isShared(OUT, bidOf(ctx), operatorKey, bid.box.subarray(96, 128), evidence)) return false
  return openWith(bid, ctx, beaconSignature, evidence.shared) === undefined
}
