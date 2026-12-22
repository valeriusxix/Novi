import { Address, hash, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk'

/**
 * What a host key signs to be registered in the host registry, built locally.
 *
 * Host keys are public, so the registry asks for proof that whoever registers
 * one holds it. The bytes match `prepare_host_proof` in contracts/host-registry:
 * the XDR of an ScVal map with keys domain ("hostproof"), host_key, network
 * (sha256 of the network passphrase), owner and registry, in that order. The
 * fixture test-fixtures/host-proof.json is checked against both sides.
 */
export const HOST_PROOF_DOMAIN = 'hostproof'

export interface HostProof {
  /** The registry contract (C...) the host is being registered in. */
  registry: string
  /** The account (G...) that registers the host and receives its earnings. */
  owner: string
  /** The host's signing key (G...). */
  hostKey: string
  networkPassphrase: string
}

export function hostProofBytes({ registry, owner, hostKey, networkPassphrase }: HostProof): Buffer {
  const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: nativeToScVal(key, { type: 'symbol' }), val })
  const map = xdr.ScVal.scvMap([
    entry('domain', nativeToScVal(HOST_PROOF_DOMAIN, { type: 'symbol' })),
    entry('host_key', xdr.ScVal.scvBytes(Keypair.fromPublicKey(hostKey).rawPublicKey())),
    entry('network', xdr.ScVal.scvBytes(hash(Buffer.from(networkPassphrase)))),
    entry('owner', new Address(owner).toScVal()),
    entry('registry', new Address(registry).toScVal()),
  ])
  return Buffer.from(map.toXDR())
}

/** The signature `register_host` asks for as `proof`. */
export function signHostProof(hostKey: Keypair, proof: Omit<HostProof, 'hostKey'>): Buffer {
  return Buffer.from(hostKey.sign(hostProofBytes({ ...proof, hostKey: hostKey.publicKey() })))
}
