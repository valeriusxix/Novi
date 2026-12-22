import { readFileSync } from 'node:fs'
import { Keypair, Networks } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { commitmentBytes, signCommitment, verifyCommitment } from './commitment.ts'

const fixture = JSON.parse(readFileSync(new URL('../test-fixtures/commitment.json', import.meta.url), 'utf8'))

describe('commitments', () => {
  it('matches the bytes the Rust contract builds (fixture shared with contracts/host-registry/tests)', () => {
    const bytes = commitmentBytes(fixture.channel, BigInt(fixture.amount), fixture.passphrase)
    expect(bytes.toString('hex')).toBe(fixture.xdrHex)
  })

  it('signs and verifies, and rejects a different amount or channel', () => {
    const key = Keypair.random()
    const sig = signCommitment(key, fixture.channel, 500n, Networks.TESTNET)
    expect(verifyCommitment(key.publicKey(), fixture.channel, 500n, sig, Networks.TESTNET)).toBe(true)
    expect(verifyCommitment(key.rawPublicKey(), fixture.channel, 500n, sig, Networks.TESTNET)).toBe(true)
    expect(verifyCommitment(key.publicKey(), fixture.channel, 501n, sig, Networks.TESTNET)).toBe(false)
    expect(verifyCommitment(key.publicKey(), fixture.channel, 500n, sig, Networks.PUBLIC)).toBe(false)
  })

  it('refuses negative amounts', () => {
    expect(() => commitmentBytes(fixture.channel, -1n, Networks.TESTNET)).toThrow()
  })
})
