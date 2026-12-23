/**
 * Sets the market up on testnet (or on the local network that `npm run local` starts):
 *
 *   1. makes accounts for the admin, the operator, the judge and a client, funded by Friendbot
 *   2. uploads and deploys the market contract
 *   3. has five demo hosts join, each with an account and prices of its own,
 *      and marks them verified (which stands in for a check of their hardware)
 *   4. offers the market to the admin account in MARKET_ADMIN (G...), if there is one. Its owner has
 *      to accept that (`accept_admin`). The key that this script made for the admin is good for
 *      nothing after that.
 *
 * Run `npm run build:contracts` first. Safe to run again: it reuses what exists.
 */
import { readFileSync } from 'node:fs'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { BEACON, calls, configScVal, contractLink, deployContract, envOr, friendbot, KeyCaller, MarketContract, rpcServer, sealKeyFrom, uploadWasm, XLM_SAC_TESTNET, xlmToStroops } from '@market/core'
import { HostClient } from '@market/sdk'
import { judgeSealKey } from '@market/judge'
import { sponsorsOf } from '../apps/operator/src/sponsor.ts'
import { key, load, logTx, save, type DemoHost } from './lib/state.ts'

/** Each is good at something, or quick, or cheap, so who wins depends on the job and on what its client cares about. */
const DEMO_HOSTS: Omit<DemoHost, 'key'>[] = [
  { name: 'Tidewater', hardware: 'Demo host, 2 vCPU', price: 'primes=0.3,hash=0.3,generate=0.4', pace: 5 },
  { name: 'Halfmoon', hardware: 'Demo host, 4 vCPU', price: 'primes=0.5,hash=0.25,generate=0.3', pace: 3 },
  { name: 'Umbra', hardware: 'Demo host, 4 vCPU', price: 'primes=0.6,hash=0.2,generate=0.35', pace: 4 },
  { name: 'Regolith', hardware: 'Demo host, 2 vCPU', price: 'primes=0.4,hash=0.35,generate=0.25', pace: 6 },
  { name: 'Perigee', hardware: 'Demo host, 8 vCPU', price: 'primes=0.8,hash=0.4,generate=0.5', pace: 2 },
]
/** Hundredths of a percent of each payment to a host. */
const FEE_BPS = 100
/** A job of this price counts in full towards a rating. */
const RATING_UNIT = xlmToStroops('1')
/** The least a job locks. */
const MIN_LOCK = xlmToStroops('1')
/** What posting a job costs, so that nobody floods the market with jobs that they call off or never award. */
const POST_FEE = xlmToStroops('0.1')
/** What a new host puts up until it has done three good jobs, so that a bad record cannot be left behind for free. */
const HOST_BOND = xlmToStroops('5')

const newAdmin = envOr('MARKET_ADMIN', '')
if (newAdmin && !StrKey.isValidEd25519PublicKey(newAdmin)) throw new Error('MARKET_ADMIN has to be the address of an account (G...), and never its secret')

const s = load()
const server = rpcServer()

console.log('Accounts')
for (const host of DEMO_HOSTS.slice(s.hosts.length)) s.hosts.push({ ...host, key: Keypair.random().secret() })
const [admin, operator, operatorSeal, sponsor, judge, judgeSeal, client] = (['admin', 'operator', 'operatorSeal', 'sponsor', 'judge', 'judgeSeal', 'client'] as const).map((role) => key(s, role))
save(s)
const accounts = [admin, operator, ...sponsorsOf(sponsor, 5), judge, client, ...s.hosts.map((h) => Keypair.fromSecret(h.key))]
for (let i = 0; i < accounts.length; i += 4) await Promise.all(accounts.slice(i, i + 4).map((k) => friendbot(k.publicKey())))
console.log(`  admin     ${admin.publicKey()}\n  operator  ${operator.publicKey()}\n  judge     ${judge.publicKey()}\n  client    ${client.publicKey()}\n  and ${s.hosts.length} hosts`)

console.log('Contract')
const wasm = readFileSync(new URL('../contracts/target/wasm32v1-none/release/market.wasm', import.meta.url))
const code = await uploadWasm(server, admin, wasm)
if (code.tx) logTx(s, 'upload the market code', code.tx)
if (s.market?.wasm !== code.wasmHash) {
  // A market that runs older code is replaced, so that fixes reach the network.
  const { contractId, tx } = await deployContract(server, admin, code.wasmHash, [
    configScVal({
      admin: admin.publicKey(),
      operator: operator.publicKey(),
      judge: judge.publicKey(),
      token: XLM_SAC_TESTNET,
      sealKey: sealKeyFrom(operatorSeal.rawSecretKey(), 'operator').publicKey,
      judgeKey: judgeSealKey(judgeSeal).publicKey,
      feeBps: FEE_BPS,
      ratingUnit: RATING_UNIT,
      minLock: MIN_LOCK,
      postFee: POST_FEE,
      hostBond: HOST_BOND,
      beaconGenesis: BEACON.genesis,
      beaconPeriod: BEACON.period,
    }),
  ])
  s.market = { id: contractId, wasm: code.wasmHash }
  for (const host of s.hosts) host.id = undefined
  logTx(s, 'deploy the market', tx)
}
console.log(`  market ${s.market.id}\n    ${contractLink(s.market.id)}`)
const kept = await new KeyCaller(admin).keep(server, s.market.id)
if (kept) logTx(s, 'pay for a month on chain', kept.hash)

console.log('Hosts')
const market = new MarketContract(server, s.market.id)
const asAdmin = new KeyCaller(admin)
// One after the other: two that are sent together would both be tried with the same next id.
for (const host of s.hosts) {
  if (host.id !== undefined) continue
  const { id, hash } = await new HostClient({ market, key: Keypair.fromSecret(host.key) }).register(host.name, host.hardware)
  host.id = id
  logTx(s, `host ${id} joins: ${host.name}`, hash)
}
const verified = new Set((await market.hosts()).filter((h) => h.verified).map((h) => h.id))
for (const host of s.hosts) if (!verified.has(host.id!)) logTx(s, `verify host ${host.id}`, (await market.send(asAdmin, calls.setVerified(host.id!, true))).hash)
console.log(`  ${s.hosts.length} hosts can bid`)

if (newAdmin && (await market.config(true)).admin === admin.publicKey()) {
  if ((await market.nextAdmin()) !== newAdmin) logTx(s, `offer the market to its admin ${newAdmin}`, (await market.send(asAdmin, calls.setAdmin(newAdmin))).hash)
  console.log(`
  !! One step is left, and only ${newAdmin} can take it:
     call accept_admin on ${market.id}, for example at https://lab.stellar.org/smart-contracts/contract-explorer
     Until then a key that was made here is the admin. If you throw that away first, nobody can replace the operator or the judge.`)
}
