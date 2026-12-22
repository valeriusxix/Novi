import { Address, hash, Keypair, nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk'

/**
 * One-way-channel commitments, built locally.
 *
 * The bytes match `prepare_commitment` in contracts/channel: the XDR of an
 * ScVal map with keys amount, channel, domain ("chancmmt") and network
 * (sha256 of the network passphrase), in that order. @stellar/mpp builds the
 * same bytes; it does not export the helper, so the market keeps its own copy and
 * a parity test against the Rust contract (see contracts/channel tests and
 * packages/core/src/commitment.test.ts).
 */
export const COMMITMENT_DOMAIN = 'chancmmt'

export function commitmentBytes(channel: string, amount: bigint, networkPassphrase: string): Buffer {
  if (amount < 0n) throw new Error('Commitment amount must not be negative')
  const networkId = hash(Buffer.from(networkPassphrase))
  const map = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: nativeToScVal('amount', { type: 'symbol' }),
      val: nativeToScVal(amount, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal('channel', { type: 'symbol' }),
      val: new Address(channel).toScVal(),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal('domain', { type: 'symbol' }),
      val: nativeToScVal(COMMITMENT_DOMAIN, { type: 'symbol' }),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal('network', { type: 'symbol' }),
      val: xdr.ScVal.scvBytes(networkId),
    }),
  ])
  return Buffer.from(map.toXDR())
}

/** Sign a cumulative commitment with the channel's commitment key. */
export function signCommitment(key: Keypair, channel: string, amount: bigint, networkPassphrase: string): Buffer {
  return Buffer.from(key.sign(commitmentBytes(channel, amount, networkPassphrase)))
}

/** Check a commitment signature against the channel's commitment public key (G... address or raw 32 bytes). */
export function verifyCommitment(
  commitmentKey: string | Uint8Array,
  channel: string,
  amount: bigint,
  sig: Uint8Array,
  networkPassphrase: string,
): boolean {
  const pub = typeof commitmentKey === 'string' ? commitmentKey : StrKey.encodeEd25519PublicKey(Buffer.from(commitmentKey))
  try {
    return Keypair.fromPublicKey(pub).verify(commitmentBytes(channel, amount, networkPassphrase), Buffer.from(sig))
  } catch {
    return false
  }
}
