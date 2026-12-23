import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { ristretto255 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concat, isShared, proveShared, randomBytes, sealKeyFrom, utf8, type Evidence, type SealKey } from './seal.ts'

/**
 * Sealed letters: what the parties of a job hand each other through the market
 * contract, where everybody can see that there is something but only its
 * reader can open it.
 *
 * Diffie-Hellman on ristretto255 between a key made for this one letter and the
 * reader's key gives a key for ChaCha20-Poly1305. `about` says what the letter
 * is and which job it belongs to. It has to be the same on both sides, so a
 * letter copied to another job does not open there.
 *
 *   letter: e*B (32) | encrypted text and its tag
 */
const { Point } = ristretto255
const L = Point.Fn
// Each key encrypts one letter, so the nonce can be fixed.
const NONCE = new Uint8Array(12)

const letterKey = (about: string, eB: Uint8Array, reader: Uint8Array, shared: Uint8Array) =>
  hkdf(sha256, shared, undefined, concat(utf8('market/letter/1'), eB, reader, utf8(about)), 32)

/** Whether these bytes can be a key that letters are sealed for. */
export function isSealKey(key: Uint8Array): boolean {
  try {
    return key.length === 32 && !Point.fromBytes(key).is0()
  } catch {
    return false
  }
}

/** What a letter takes up beyond its text, in bytes: the key made for it, and the seal. */
export const LETTER_EXTRA = 32 + 16

export function sealLetter(text: string, about: string, reader: Uint8Array): Uint8Array {
  const e = L.create(BigInt(`0x${Buffer.from(randomBytes(48)).toString('hex')}`))
  return e === 0n ? sealLetter(text, about, reader) : sealWith(e, text, about, reader)
}

function sealWith(e: bigint, text: string, about: string, reader: Uint8Array): Uint8Array {
  if (!isSealKey(reader)) throw new Error('that is not a key to seal for')
  const eB = Point.BASE.multiply(e).toBytes()
  const shared = Point.fromBytes(reader).multiply(e).toBytes()
  return concat(eB, chacha20poly1305(letterKey(about, eB, reader, shared), NONCE).encrypt(utf8(text)))
}

/**
 * A letter that its writer can open again too (`openOwnLetter`), because the key
 * made for it follows from a secret of the writer's. `about` has to name the
 * very text, for example by its hash: two texts must not share a key.
 */
export const sealOwnLetter = (text: string, about: string, reader: Uint8Array, writer: Uint8Array): Uint8Array => sealWith(ownKey(about, writer).secret, text, about, reader)

const ownKey = (about: string, writer: Uint8Array) => sealKeyFrom(writer, `letter/${about}`)

/** The text of a letter that this writer sealed for `reader` with `sealOwnLetter`. */
export function openOwnLetter(letter: Uint8Array, about: string, reader: Uint8Array, writer: Uint8Array): string | undefined {
  const { secret, publicKey } = ownKey(about, writer)
  if (!isSealKey(reader) || !Buffer.from(publicKey).equals(Buffer.from(letter.subarray(0, 32)))) return undefined
  return openShared(letter, about, reader, Point.fromBytes(reader).multiply(secret).toBytes())
}

/** The letter's text, or undefined if it was not sealed for this key and about this. */
export function openLetter(letter: Uint8Array, about: string, reader: SealKey): string | undefined {
  const eB = letter.subarray(0, 32)
  return isSealKey(eB) ? openShared(letter, about, reader.publicKey, Point.fromBytes(eB).multiply(reader.secret).toBytes()) : undefined
}

function openShared(letter: Uint8Array, about: string, reader: Uint8Array, shared: Uint8Array): string | undefined {
  try {
    return new TextDecoder().decode(chacha20poly1305(letterKey(about, letter.subarray(0, 32), reader, shared), NONCE).decrypt(letter.subarray(32)))
  } catch {
    return undefined
  }
}

const LETTER = 'market/letter-evidence/1'

/** What lets somebody else open this one letter, or see that it does not open. Undefined if nobody at all could open it. */
export const letterEvidence = (letter: Uint8Array, about: string, reader: SealKey): Evidence | undefined => proveShared(LETTER, [utf8(about)], reader, letter.subarray(0, 32))

/** Open somebody else's letter with that: its text, or none if it does not open. Undefined if the evidence is not for this letter and this reader. */
export function openWithEvidence(letter: Uint8Array, about: string, reader: Uint8Array, evidence: Evidence): { text?: string } | undefined {
  if (!isShared(LETTER, [utf8(about)], reader, letter.subarray(0, 32), evidence)) return undefined
  return { text: openShared(letter, about, reader, evidence.shared) }
}
