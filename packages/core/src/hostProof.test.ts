import { readFileSync } from 'node:fs'
import { Keypair, Networks } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { hostProofBytes, signHostProof } from './hostProof.ts'

const f = JSON.parse(readFileSync(new URL('../test-fixtures/host-proof.json', import.meta.url), 'utf8'))
const proof = { registry: f.registry, owner: f.owner, hostKey: f.hostKey, networkPassphrase: f.passphrase }

describe('host key proofs', () => {
  it('match the bytes the registry contract builds (fixture shared with contracts/host-registry/tests)', () => {
    expect(hostProofBytes(proof).toString('hex')).toBe(f.xdrHex)
  })

  it('hold for one owner, registry and network only', () => {
    const key = Keypair.random()
    const mine = { ...proof, hostKey: key.publicKey() }
    const sig = signHostProof(key, proof)
    expect(key.verify(hostProofBytes(mine), sig)).toBe(true)
    for (const other of [{ owner: Keypair.random().publicKey() }, { registry: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC' }, { networkPassphrase: Networks.PUBLIC }]) {
      expect(key.verify(hostProofBytes({ ...mine, ...other }), sig), JSON.stringify(other)).toBe(false)
    }
  })
})
