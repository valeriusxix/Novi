/**
 * Sets the market up on testnet (or on the local network that `npm run local` starts):
 *
 *   1. makes the admin, relay and renter accounts, funded by Friendbot
 *   2. uploads the contracts and deploys the market
 *   3. registers five demo hosts, each with its own owner, key, bond and price,
 *      and verifies them (which stands in for hardware attestation)
 *
 * Run `npm run build:contracts` first. Safe to run again: it reuses what exists.
 */
import { readFileSync } from 'node:fs'
import { Keypair } from '@stellar/stellar-sdk'
import {
  BEACON,
  configScVal,
  contractLink,
  deployContract,
  friendbot,
  MarketContract,
  rpcServer,
  sealKeyFrom,
  uploadWasm,
  XLM_SAC_TESTNET,
  xlmToStroops,
} from '../packages/core/src/index.ts'
import { key, load, logTx, save } from './lib/state.ts'

/** Each is the best at something, as machines are, so it depends on the job who wins. */
const DEMO_HOSTS = ['primes=0.004,hash=0.0085,generate=0.009', 'primes=0.005,hash=0.005,generate=0.0065', 'primes=0.0062,hash=0.0042,generate=0.008', 'primes=0.0075,hash=0.0061,generate=0.0055', 'primes=0.009,hash=0.007,generate=0.0045'].map(
  (price) => ({ hardware: 'Demo host (attestation mocked)', price }),
)
/** What a host that wins and does not show up loses. */
const STAKE = xlmToStroops('5')
const BOND = xlmToStroops('20')

const wasm = (name: string) => readFileSync(new URL(`../contracts/target/wasm32v1-none/release/${name}.wasm`, import.meta.url))

const s = load()
const server = rpcServer()

console.log('Accounts')
for (const host of DEMO_HOSTS.slice(s.hosts.length)) s.hosts.push({ ...host, key: Keypair.random().secret(), owner: Keypair.random().secret() })
const [admin, relay, renter] = (['admin', 'relay', 'renter'] as const).map((role) => key(s, role))
save(s)
const accounts = [admin, relay, renter, ...s.hosts.flatMap((h) => [h.key, h.owner].map((k) => Keypair.fromSecret(k)))]
for (let i = 0; i < accounts.length; i += 4) await Promise.all(accounts.slice(i, i + 4).map((k) => friendbot(k.publicKey())))
console.log(`  admin   ${admin.publicKey()}\n  relay   ${relay.publicKey()}\n  renter  ${renter.publicKey()}\n  and ${s.hosts.length} hosts, each with an owner`)

console.log('Contracts')
const channel = await uploadWasm(server, admin, wasm('channel'))
if (channel.tx) logTx(s, 'upload the payment channel code', channel.tx)
const code = await uploadWasm(server, admin, wasm('market'))
if (code.tx) logTx(s, 'upload the market code', code.tx)
if (s.market?.wasm !== code.wasmHash) {
  // A market that runs older code is replaced, so that fixes reach the network.
  const { contractId, tx } = await deployContract(server, admin, code.wasmHash, [
    configScVal({
      admin: admin.publicKey(),
      relay: relay.publicKey(),
      token: XLM_SAC_TESTNET,
      sealKey: sealKeyFrom(relay.rawSecretKey()).publicKey,
      stake: STAKE,
      beaconGenesis: BEACON.genesis,
      beaconPeriod: BEACON.period,
    }),
  ])
  s.market = { id: contractId, wasm: code.wasmHash }
  for (const host of s.hosts) host.id = undefined
  logTx(s, 'deploy the market', tx)
}
console.log(`  market ${s.market.id}\n    ${contractLink(s.market.id)}`)

console.log('Hosts')
const market = new MarketContract(server, s.market.id)
// One after the other: two that are sent together would both be simulated with the same next id.
for (const host of s.hosts) {
  if (host.id !== undefined) continue
  const { id, hash } = await market.registerHost(Keypair.fromSecret(host.owner), Keypair.fromSecret(host.key), host.hardware, BOND)
  host.id = id
  logTx(s, `register host ${id}: ${host.hardware}`, hash)
}
const listed = new Set((await market.hosts()).map((h) => h.id))
for (const host of s.hosts) if (!listed.has(host.id!)) logTx(s, `verify host ${host.id}`, (await market.setVerified(admin, host.id!, true)).hash)
console.log(`  ${s.hosts.length} hosts can bid`)
