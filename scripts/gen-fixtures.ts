// Regenerates the parity fixtures shared by the TS and Rust tests: bytes that both sides must build the same way.
import { writeFileSync } from 'node:fs'
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk'
import { commitmentBytes } from '../packages/core/src/commitment.ts'
import { hostProofBytes, signHostProof } from '../packages/core/src/hostProof.ts'
import { auctionTag } from '../packages/core/src/market.ts'

const passphrase = Networks.TESTNET

function write(name: string, fixture: Record<string, string>) {
  writeFileSync(new URL(`../packages/core/test-fixtures/${name}.json`, import.meta.url), JSON.stringify(fixture, null, 2) + '\n')
  console.log(`wrote ${name}`)
}

const channel = StrKey.encodeContract(Buffer.alloc(32, 0xab))
const amount = '1234567'
write('commitment', { channel, amount, passphrase, xdrHex: commitmentBytes(channel, BigInt(amount), passphrase).toString('hex') })

// A key made up for this test, so its signature can be checked by the contract too.
const hostKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7))
const market = StrKey.encodeContract(Buffer.alloc(32, 0xcd))
const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey()
write('host-proof', {
  market,
  owner,
  hostKey: hostKey.publicKey(),
  hostKeyHex: Buffer.from(hostKey.rawPublicKey()).toString('hex'),
  passphrase,
  xdrHex: hostProofBytes({ market, owner, hostKey: hostKey.publicKey(), networkPassphrase: passphrase }).toString('hex'),
  sigHex: signHostProof(hostKey, { market, owner, networkPassphrase: passphrase }).toString('hex'),
  auction: '123456',
  tagHex: Buffer.from(auctionTag(market, 123456, passphrase)).toString('hex'),
})
