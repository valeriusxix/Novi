import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { bls12_381 as bls } from '@noble/curves/bls12-381.js'
import { ristretto255 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { poseidon4 } from 'poseidon-lite/poseidon4'
import { roundPoint, type BeaconInfo } from './beacon.ts'

/**
 * Sealed prices.
 *
 * A bid is a commitment to a price, and a box with the price in it. The box is
 * locked twice, and opening it takes both keys:
 *
 * - the beacon's signature for a round just after bidding ends. Until then
 *   nobody can open it, the relay included, so nobody can bid on what they saw
 *   or tell a friend what to beat;
 * - a secret only the relay shares with that box. The beacon's signature is
 *   public, so without this second lock everyone could read every price
 *   afterwards. With it, only the relay can, and what it proves about the
 *   prices (zk/circuit) does not show them.
 *
 * In more detail: `t` and `e` are random. The first secret is the pairing
 * e(H(round), beacon key)^t, which the beacon's signature gives back as
 * e(signature, t*G2) (identity-based encryption, as in drand's tlock). The
 * second is Diffie-Hellman on ristretto255, e*X for the relay's key X. A key
 * from both encrypts the price and the salt with ChaCha20-Poly1305.
 *
 * The box is signed with `e`, over the whole bid. That matters when a box cannot
 * be opened: the relay then publishes the secret it shares with it, so that
 * everyone can see for themselves. Somebody who copied the e*B of another host's
 * box into a broken one of their own would get that host's secret published. But
 * they do not know `e`, so their box is refused for its signature, and no secret
 * has to be shown.
 *
 *   box: t*G2 (96) | e*B (32) | encrypted price and salt (55) | signature (64)
 */
export const BOX_BYTES = 247

const { Point } = ristretto255
const L = Point.Fn
type RistrettoPoint = InstanceType<typeof Point>

/** The number field that commitments and proofs live in (BN254's). */
export const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
export const MAX_PRICE = (1n << 64n) - 1n

/** What a bid is for. A bid is good for one host in one auction only. */
export interface BidContext {
  /** The auction's tag (`auctionTag`). */
  tag: Uint8Array
  hostId: number
  /** The beacon round that opens it. */
  round: bigint
}

export interface OpenedBid {
  price: bigint
  salt: Uint8Array
}

export interface SealedBid {
  commitment: Uint8Array
  box: Uint8Array
}

/** The relay's published reason for leaving a bid out. */
export interface Evidence {
  /** The secret it shares with the box, or zeros if the box is not signed properly (which anyone can see). */
  shared: Uint8Array
  /** That `shared` is the right one. */
  proof: Uint8Array
}

const utf8 = (s: string) => new TextEncoder().encode(s)

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function numberBytes(n: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size)
  for (let i = size - 1; i >= 0; i--, n >>= 8n) out[i] = Number(n & 0xffn)
  if (n !== 0n) throw new Error('number is too large')
  return out
}

const toNumber = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n)

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

const randomBytes = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n))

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

/** `Poseidon(tag, host id, price, salt)`, as in zk/circuit. */
export function bidCommitment(ctx: Pick<BidContext, 'tag' | 'hostId'>, bid: OpenedBid): Uint8Array {
  return numberBytes(poseidon4([toNumber(ctx.tag), BigInt(ctx.hostId), bid.price, toNumber(bid.salt)]), 32)
}

// ── The relay's seal key ─────────────────────────────────────────────────────

export interface SealKey {
  secret: bigint
  /** What hosts seal for. It is in the market contract's config. */
  publicKey: Uint8Array
}

/** A seal key made from the relay's account secret, so there is one secret to keep and not two. */
export function sealKeyFrom(secret: Uint8Array): SealKey {
  const n = wide(hkdf(sha256, secret, undefined, utf8('market/seal-key/1'), 64), L.ORDER)
  if (n === 0n) throw new Error('unusable secret')
  return { secret: n, publicKey: Point.BASE.multiply(n).toBytes() }
}

// ── Sealing ──────────────────────────────────────────────────────────────────

function boxKey(ctx: BidContext, u: Uint8Array, e: Uint8Array, beaconSecret: Uint8Array, shared: Uint8Array): Uint8Array {
  const info = concat(utf8('market/bid/1'), ctx.tag, numberBytes(BigInt(ctx.hostId), 4), numberBytes(ctx.round, 8), u, e)
  return hkdf(sha256, concat(beaconSecret, shared), undefined, info, 32)
}

// Each key encrypts one box, so the nonce can be fixed.
const NONCE = new Uint8Array(12)

const gt = (x: ReturnType<typeof bls.pairing>) => bls.fields.Fp12.toBytes(x)

function signedPart(ctx: BidContext, commitment: Uint8Array, box: Uint8Array): Uint8Array[] {
  return [ctx.tag, numberBytes(BigInt(ctx.hostId), 4), numberBytes(ctx.round, 8), commitment, box.subarray(0, 183)]
}

/** Commit to a price and seal it. */
export function sealBid(price: bigint, ctx: BidContext, to: { relay: Uint8Array; beacon: Pick<BeaconInfo, 'publicKey'> }): SealedBid {
  if (price < 0n || price > MAX_PRICE) throw new Error('price does not fit')
  const salt = randomBytes(31)
  const commitment = bidCommitment(ctx, { price, salt })

  const t = randomScalar(bls.fields.Fr.ORDER)
  const u = bls.G2.Point.BASE.multiply(t).toBytes()
  const beaconSecret = gt(bls.pairing(roundPoint(ctx.round).multiply(t), bls.G2.Point.fromHex(to.beacon.publicKey)))
  const e = randomScalar(L.ORDER)
  const eB = Point.BASE.multiply(e).toBytes()
  const shared = Point.fromBytes(to.relay).multiply(e).toBytes()
  const inside = chacha20poly1305(boxKey(ctx, u, eB, beaconSecret, shared), NONCE).encrypt(concat(numberBytes(price, 8), salt))
  const unsigned = concat(u, eB, inside)

  const k = randomScalar(L.ORDER)
  const r = Point.BASE.multiply(k).toBytes()
  const c = challenge('market/bid-signature/1', r, ...signedPart(ctx, commitment, unsigned))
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
export function isSignedProperly({ commitment, box }: SealedBid, ctx: BidContext): boolean {
  if (box.length !== BOX_BYTES) return false
  const [eB, r, s] = [readPoint(box.subarray(96, 128)), readPoint(box.subarray(183, 215)), readScalar(box.subarray(215))]
  if (!eB || !r || s === undefined) return false
  const c = challenge('market/bid-signature/1', r.toBytes(), ...signedPart(ctx, commitment, box))
  return Point.BASE.multiplyUnsafe(s).equals(r.add(eB.multiplyUnsafe(c)))
}

/** Open a box with both secrets. Undefined unless it holds the price and salt that were committed to. */
function openWith({ commitment, box }: SealedBid, ctx: BidContext, beaconSignature: string, shared: Uint8Array): OpenedBid | undefined {
  try {
    const u = box.subarray(0, 96)
    const point = bls.G2.Point.fromBytes(u)
    point.assertValidity()
    const beaconSecret = gt(bls.pairing(bls.G1.Point.fromHex(beaconSignature), point))
    const inside = chacha20poly1305(boxKey(ctx, u, box.subarray(96, 128), beaconSecret, shared), NONCE).decrypt(box.subarray(128, 183))
    const bid = { price: toNumber(inside.subarray(0, 8)), salt: inside.slice(8) }
    return equal(bidCommitment(ctx, bid), commitment) ? bid : undefined
  } catch {
    return undefined
  }
}

/** Open a bid. The relay can, once the beacon's round is out. If it cannot be opened, this returns the evidence for that. */
export function openBid(bid: SealedBid, ctx: BidContext, relay: SealKey, beaconSignature: string): { opened: OpenedBid } | { evidence: Evidence } {
  if (!isSignedProperly(bid, ctx)) return { evidence: { shared: new Uint8Array(32), proof: new Uint8Array(64) } }
  const eB = Point.fromBytes(bid.box.subarray(96, 128))
  const shared = eB.multiply(relay.secret).toBytes()
  const opened = openWith(bid, ctx, beaconSignature, shared)
  if (opened) return { opened }
  // The same number x behind X = x*B and shared = x*eB (Chaum-Pedersen).
  const k = randomScalar(L.ORDER)
  const c = evidenceChallenge(ctx, relay.publicKey, eB, shared, Point.BASE.multiply(k), eB.multiply(k))
  return { evidence: { shared, proof: concat(L.toBytes(c), L.toBytes(L.create(k + c * relay.secret))) } }
}

function evidenceChallenge(ctx: BidContext, relay: Uint8Array, eB: RistrettoPoint, shared: Uint8Array, a: RistrettoPoint, b: RistrettoPoint): bigint {
  return challenge('market/evidence/1', ctx.tag, numberBytes(BigInt(ctx.hostId), 4), relay, eB.toBytes(), shared, a.toBytes(), b.toBytes())
}

/**
 * Check the relay's evidence that a bid could not be opened. Anyone can: it
 * takes what is on chain and the beacon's public signature. False means the
 * relay left out a bid that was good.
 */
export function checkEvidence(bid: SealedBid, ctx: BidContext, relayKey: Uint8Array, beaconSignature: string, { shared, proof }: Evidence): boolean {
  if (!isSignedProperly(bid, ctx)) return true
  const eB = Point.fromBytes(bid.box.subarray(96, 128))
  const [x, d, c, s] = [readPoint(relayKey), readPoint(shared), readScalar(proof.subarray(0, 32)), readScalar(proof.subarray(32))]
  if (!x || !d || c === undefined || s === undefined) return false
  const a = Point.BASE.multiplyUnsafe(s).subtract(x.multiplyUnsafe(c))
  const b = eB.multiplyUnsafe(s).subtract(d.multiplyUnsafe(c))
  if (evidenceChallenge(ctx, relayKey, eB, shared, a, b) !== c) return false
  return openWith(bid, ctx, beaconSignature, shared) === undefined
}
