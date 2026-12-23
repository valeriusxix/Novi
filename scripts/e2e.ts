/**
 * The whole market end to end, from sealed bids to audited receipts:
 *
 *   1. The relay and five demo hosts start, each a process of its own.
 *   2. A fresh session account is funded through Nethermind's private pool and
 *      opens a payment channel to the relay.
 *   3. Two hosts that do not play fair join one auction: one bids next to nothing
 *      and never shows up, the other sends a bid that cannot be opened.
 *   4. The agent SDK rents compute: a job that finishes, one that is cut off at
 *      its budget and one that nobody wants for the price. An MCP client rents too.
 *   5. The relay closes the channel and anchors the receipts, and they are
 *      audited against the chain: every auction, host, price and payment.
 *   6. The host that never showed up has lost its stake.
 *
 * Needs `npm run testnet:setup` and (for private funding) `npm run build:fund`.
 *   MARKET_E2E_FUND=plain   fund the session straight from the renter instead
 *   MARKET_HOST_MODEL=...   also run a small language model job (needs @huggingface/transformers)
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Address, Keypair, Operation } from '@stellar/stellar-sdk'
import {
  auctionTag,
  BOX_BYTES,
  channelNumber,
  CHANNEL_WASM,
  contractLink,
  friendbot,
  MarketContract,
  openChannel,
  rpcServer,
  sealBid,
  sendClassicOp,
  simulateCall,
  stroopsToXlm,
  XLM_SAC_TESTNET,
  xlmToStroops,
  type JobSpec,
  type SealedBid,
} from '../packages/core/src/index.ts'
import { BEACON } from '../packages/core/src/beacon.ts'
import { readPrices } from '../apps/host/src/prices.ts'
import { MarketClient, type RentResult } from '../packages/sdk/src/index.ts'
import { fundSessionPrivately } from './lib/fund.ts'
import { ROOT, sleep, startScript, stopAll, until } from './lib/processes.ts'
import { key, load, logTx, type DemoHost, type State } from './lib/state.ts'

const RELAY_PORT = 8787
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`
const MAX_PRICE = '0.01'

const server = rpcServer()

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`not as expected: ${what}`)
}

/** Show an auction as anyone can see it on chain, and check that the cheapest host won at the runner-up's price. */
async function showAuction(market: MarketContract, r: Pick<RentResult, 'auction' | 'hostId'>, hosts: DemoHost[]) {
  const a = await market.auction(r.auction)
  console.log(`    auction ${a.id}: ${a.bids.length} sealed bids, up to ${stroopsToXlm(a.maxPrice)} XLM a second`)
  console.log(`    host ${a.winner} won and is paid ${stroopsToXlm(a.price!)} XLM a second, what the runner-up asked`)
  const asked = a.bids
    .filter((b) => !b.unreadable)
    .map((b) => ({ id: b.hostId, price: readPrices(hosts.find((h) => h.id === b.hostId)!.price)(a.kind as JobSpec['kind'])! }))
    .sort((x, y) => (x.price < y.price ? -1 : 1))
  check(a.bids.length === hosts.length, `${hosts.length} bids in auction ${a.id}, not ${a.bids.length}`)
  check(a.winner === asked[0].id && a.winner === r.hostId, `host ${asked[0].id} asked the least`)
  check(a.price === asked[1].price, `the runner-up asked ${asked[1].price}`)
}

function show(label: string, r: RentResult) {
  console.log(`  ${label}: ${r.state} after ${r.seconds}s, paid ${r.spentXlm} XLM to host ${r.hostId}`)
  if (r.output !== undefined) console.log(`    output ${JSON.stringify(r.output)}`)
  if (r.stopReason) console.log(`    ${r.stopReason}`)
}

/** The two hosts of step 3. They bid from here, in the next auction, and do nothing else. */
async function roughHosts(s: State, market: MarketContract) {
  const admin = key(s, 'admin')
  const join = async (name: string) => {
    const [hostKey, owner] = [Keypair.random(), Keypair.random()]
    await Promise.all([hostKey, owner].map((k) => friendbot(k.publicKey())))
    const { id } = await market.registerHost(owner, hostKey, name, xlmToStroops('20'))
    await market.setVerified(admin, id, true)
    return { key: hostKey, owner, id }
  }
  const noShow = await join('A host that never shows up')
  const broken = await join('A host that sends broken bids')
  const next = await market.auctionCount()
  const { sealKey } = await market.config()
  const bids = (async () => {
    const a = await until('the next auction', () => market.auction(next), 120)
    const seal = (hostId: number): SealedBid => sealBid(1n, { tag: auctionTag(market.id, next), hostId, round: a.round }, { relay: sealKey, beacon: BEACON })
    const rubbish = { ...seal(broken.id), box: crypto.getRandomValues(new Uint8Array(BOX_BYTES)) }
    await Promise.all([market.bid(noShow.key, next, noShow.id, seal(noShow.id)), market.bid(broken.key, next, broken.id, rubbish)])
  })()
  return { auction: next, noShow, broken, bids }
}

async function main() {
  const s = load()
  if (!s.market || s.hosts.some((h) => h.id === undefined)) throw new Error('Run npm run testnet:setup first.')
  const market = new MarketContract(server, s.market.id)
  const [relay, renter] = [key(s, 'relay'), key(s, 'renter')]

  console.log(`1. Start the relay and ${s.hosts.length} hosts`)
  startScript('relay', 'apps/relay/src/main.ts', { MARKET_RELAY_SECRET: relay.secret(), MARKET_CONTRACT: market.id, PORT: String(RELAY_PORT) })
  const online = (n: number) => until(`${n} hosts at the relay`, async () => ((await (await fetch(`${RELAY_URL}/info`)).json()) as { hostsOnline: number }).hostsOnline >= n, 180)
  for (const [i, h] of s.hosts.entries()) {
    startScript(`host ${h.id}`, 'apps/host/src/main.ts', {
      MARKET_HOST_SECRET: h.key,
      MARKET_CONTRACT: market.id,
      MARKET_HOST_PRICE: h.price,
      MARKET_RELAY_KEY: relay.publicKey(),
      MARKET_RELAY_URL: RELAY_URL,
      PORT: String(RELAY_PORT + 1 + h.id!),
    })
    if (i === 0 && process.env.MARKET_HOST_MODEL) await online(1) // it downloads the model for all of them
  }
  await online(s.hosts.length)

  console.log('2. Fund a fresh session account and open a channel to the relay')
  let session: Keypair
  let withdrawn: bigint
  if (process.env.MARKET_E2E_FUND === 'plain') {
    session = Keypair.random()
    const tx = await sendClassicOp(server, renter, Operation.createAccount({ destination: session.publicKey(), startingBalance: '10' }))
    logTx(s, 'renter funds the session account directly (not private)', tx.hash)
    withdrawn = xlmToStroops('7')
  } else {
    ;({ session, withdrawn } = await fundSessionPrivately({ server, state: s, renter, relay, deposit: xlmToStroops('10') }))
  }
  const XLM = xlmToStroops('1')
  const deposit = ((withdrawn - XLM) / XLM) * XLM
  const { channel, tx: openTx } = await openChannel({ server, payer: session, payee: relay.publicKey(), deposit, channelWasmHash: CHANNEL_WASM })
  logTx(s, `session opens channel ${channel} with ${stroopsToXlm(deposit)} XLM`, openTx)
  const agent = new MarketClient({ relayUrl: RELAY_URL, channel, key: session, market, server, maxPricePerSec: MAX_PRICE })

  console.log('3. Two hosts that do not play fair')
  const rough = await roughHosts(s, market)
  const [refused] = await Promise.all([
    agent.rentCompute({ kind: 'primes', n: 1000 }, { maxSpend: '0.05' }).then(
      () => 'nothing',
      (e: Error) => e.message,
    ),
    rough.bids,
  ])
  console.log(`  the agent is told: ${refused}`)
  check(/not charged: the host that won cannot be reached/.test(refused), 'the winner cannot be reached, and nothing is charged')
  const spoiled = await market.auction(rough.auction)
  check(spoiled.winner === rough.noShow.id, 'the lowest bid won')
  check(spoiled.bids.find((b) => b.hostId === rough.broken.id)?.unreadable, 'the broken bid was left out')
  console.log(`  auction ${spoiled.id}: the broken bid was left out, with evidence, and the auction went on without it`)
  await market.setActive(rough.broken.owner, rough.broken.id, false)

  console.log('4. The agent rents compute')
  const results: Record<string, RentResult> = {}
  results.primes = await agent.rentCompute({ kind: 'primes', n: 30_000_000 }, { maxSpend: '0.2' })
  show('count primes up to 30 million (max 0.2 XLM)', results.primes)
  check(results.primes.state === 'done', 'the primes job finishes within its budget')
  await showAuction(market, results.primes, s.hosts)
  results.capped = await agent.rentCompute({ kind: 'hash', input: 'market', rounds: 1_000_000_000 }, { maxSpend: '0.015' })
  show('a billion sha256 rounds with only 0.015 XLM', results.capped)
  await showAuction(market, results.capped, s.hosts)
  check(results.capped.state === 'stopped' && results.capped.seconds === 3, 'the capped job stops after 3 paid seconds')

  const tooCheap = await agent.rentCompute({ kind: 'primes', n: 1000 }, { maxSpend: '0.01', maxPricePerSec: '0.001' }).then(
    () => 'nothing',
    (e: Error) => e.message,
  )
  console.log(`  for 0.001 XLM a second: ${tooCheap}`)
  check(/no host offered to do it for that price/.test(tooCheap), 'no host works for less than its price')

  const mcp = new Client({ name: 'market-e2e-agent', version: '0.1.0' })
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [`${ROOT}packages/mcp/bin/market-mcp.mjs`],
      env: { ...process.env, MARKET_RELAY_URL: RELAY_URL, MARKET_CHANNEL: channel, MARKET_SESSION_SECRET: session.secret(), MARKET_CONTRACT: market.id, MARKET_MAX_PRICE_PER_SEC: MAX_PRICE } as Record<string, string>,
    }),
  )
  const call = (await mcp.callTool({ name: 'rent_compute', arguments: { job: { kind: 'hash', input: 'agent', rounds: 200_000 }, max_spend: '0.02' } }, undefined, {
    onprogress: () => undefined,
    resetTimeoutOnProgress: true,
  })) as { content: { text: string }[]; isError?: boolean }
  await mcp.close()
  const mcpOut = JSON.parse(call.content[0].text)
  check(!call.isError && mcpOut.state === 'done', `the MCP tool runs a job: ${call.content[0].text}`)
  console.log(`  rent_compute via MCP: ${mcpOut.state} after ${mcpOut.seconds}s, paid ${mcpOut.spentXlm} XLM, digest ${mcpOut.output.digest.slice(0, 16)}…`)
  await showAuction(market, mcpOut, s.hosts)
  await agent.sync()

  if (process.env.MARKET_HOST_MODEL) {
    results.generate = await agent.rentCompute({ kind: 'generate', prompt: 'Stellar is a network that', maxTokens: 24 }, { maxSpend: '0.3' })
    show('small language model', results.generate)
    await showAuction(market, results.generate, s.hosts)
  }

  console.log('5. Close the channel and audit the receipts')
  const closed = await agent.close()
  if (closed.closeTx) logTx(s, `relay closes the channel at ${stroopsToXlm(BigInt(closed.total))} XLM`, closed.closeTx)
  if (closed.anchorTx) logTx(s, `relay anchors ${closed.count} receipts (root ${closed.root.slice(0, 16)}…)`, closed.anchorTx)
  const audit = await agent.audit()
  audit.problems.forEach((p) => console.log(`    problem: ${p}`))
  check(audit.ok, 'the receipts match the chain')
  console.log(`  ${audit.count} receipts, ${stroopsToXlm(audit.total)} XLM: they match the root on chain, and every host was paid what they say`)
  check((await channelNumber(server, session.publicKey(), channel, 'withdrawn')) === agent.spent, 'the channel paid out what the agent signed for')
  for (const id of new Set(Object.values(results).map((r) => r.hostId))) {
    const host = await market.host(id)
    const owned = (await simulateCall(server, host.owner, XLM_SAC_TESTNET, 'balance', [new Address(host.owner).toScVal()])) as bigint
    console.log(`  host ${id}: ${host.jobs} jobs, ${host.seconds}s, ${stroopsToXlm(host.earned)} XLM earned; its owner now has ${stroopsToXlm(owned)} XLM`)
  }

  console.log('6. The host that never showed up')
  await until('the forfeit', async () => (await market.auction(rough.auction)).state === 'forfeited', 240)
  const absent = await market.host(rough.noShow.id)
  check(!absent.active && absent.missed === 1 && absent.bond === xlmToStroops('15'), 'it lost its stake and is suspended')
  console.log(`  it lost its stake of 5 XLM and is suspended`)

  mkdirSync(`${ROOT}.market/e2e`, { recursive: true })
  const write = (name: string, data: unknown) =>
    writeFileSync(`${ROOT}.market/e2e/${name}.json`, JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v), 2))
  write('receipts', { market: market.id, channel, relay: relay.publicKey(), receipts: agent.receipts })
  write('summary', {
    at: new Date().toISOString(),
    market: market.id,
    marketLink: contractLink(market.id),
    session: session.publicKey(),
    channel,
    jobs: Object.fromEntries(Object.entries(results).map(([k, r]) => [k, { auction: r.auction, state: r.state, seconds: r.seconds, spentXlm: r.spentXlm, output: r.output }])),
    mcp: { auction: mcpOut.auction, state: mcpOut.state, seconds: mcpOut.seconds, spentXlm: mcpOut.spentXlm },
    closed,
    audit,
    auctions: await market.recent(20),
    txs: s.txs.slice(-30),
  })
  console.log('\nEnd-to-end run passed: sealed bids → proven award → paid job → audited receipts.')
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(async () => {
    stopAll()
    await sleep(200)
    process.exit()
  })
