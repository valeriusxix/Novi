import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { ristretto255 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concat, randomBytes, utf8, type SealKey } from './seal.ts'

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

export function sealLetter(text: string, about: string, reader: Uint8Array): Uint8Array {
  if (!isSealKey(reader)) throw new Error('that is not a key to seal for')
  const e = L.fromBytes(L.toBytes(L.create(BigInt(`0x${Buffer.from(randomBytes(48)).toString('hex')}`))))
  if (e === 0n) return sealLetter(text, about, reader)
  const eB = Point.BASE.multiply(e).toBytes()
  const shared = Point.fromBytes(reader).multiply(e).toBytes()
  return concat(eB, chacha20poly1305(letterKey(about, eB, reader, shared), NONCE).encrypt(utf8(text)))
}

/** The letter's text, or undefined if it was not sealed for this key and about this. */
export function openLetter(letter: Uint8Array, about: string, reader: SealKey): string | undefined {
  try {
    const eB = letter.subarray(0, 32)
    if (!isSealKey(eB)) return undefined
    const shared = Point.fromBytes(eB).multiply(reader.secret).toBytes()
    return new TextDecoder().decode(chacha20poly1305(letterKey(about, eB, reader.publicKey, shared), NONCE).decrypt(letter.subarray(32)))
  } catch {
    return undefined
  }
}
