/**
 * The whole flow on testnet, agent to receipt:
 *
 *   1. A demo host is listed in the host registry and verified by the admin
 *      (verification stands in for GPU attestation, which is mocked).
 *   2. The relay and the host start; the host announces itself to the relay.
 *   3. A fresh session account is funded through Nethermind's private pool
 *      and opens a one-way channel to the relay.
 *   4. The agent SDK rents compute: one job that finishes, and one that is cut
 *      off when its max_spend runs out. Then an MCP client calls the
 *      `rent_compute` tool on the same channel.
 *   5. The relay records each job in the registry, pays the host owner,
 *      closes the channel and anchors the receipts root.
 *   6. The receipts are audited against the root on chain.
 *
 * Needs `npm run testnet:setup` and (for private funding) `npm run build:fund`.
 *   MARKET_E2E_FUND=plain   fund the session straight from the renter instead
 *   MARKET_HOST_MODEL=...   also run a small language model job (needs @huggingface/transformers)
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { Address, Keypair, nativeToScVal, Operation, xdr } from '@stellar/stellar-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  channelNumber,
  contractLink,
  invoke,
  openChannel,
  rpcServer,
  sendClassicOp,
  signHostProof,
  simulateCall,
  stroopsToXlm,
  TESTNET,
  xlmToStroops,
} from '../packages/core/src/index.ts'
import { MarketClient, type RentResult } from '../packages/sdk/src/index.ts'
import { fundSessionPrivately } from './lib/fund.ts'
import { key, load, logTx, save } from './lib/state.ts'

const ROOT = new URL('../', import.meta.url).pathname
const RELAY_PORT = 8787
const HOST_PORT = 8788
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`
const PRICE = xlmToStroops('0.01')
const HARDWARE = 'Demo CPU host (no GPU; attestation mocked)'

const children: ChildProcess[] = []
function start(name: string, file: string, env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', file], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  const pipe = (d: Buffer) =>
    d
      .toString()
      .split('\n')
      .filter(Boolean)
      .forEach((l) => console.log(`    [${name}] ${l}`))
  child.stdout!.on('data', pipe)
  child.stderr!.on('data', pipe)
  children.push(child)
  return child
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function show(label: string, r: RentResult) {
  console.log(`  ${label}: ${r.state} after ${r.seconds}s, paid ${r.spentXlm} XLM to host ${r.hostId}`)
  if (r.output !== undefined) console.log(`    output ${JSON.stringify(r.output)}`)
  if (r.stopReason) console.log(`    ${r.stopReason}`)
}

async function main() {
  const s = load()
  if (!s.contracts.registry || !s.wasm.channel) throw new Error('Run npm run testnet:setup first.')
  const registry = s.contracts.registry
  const server = rpcServer()
  const admin = key(s, 'admin')
  const relay = key(s, 'relay')
  const renter = key(s, 'renter')
  const hostOwner = key(s, 'hostOwner')
  s.hostKeys ??= {}
  s.hostKeys.demo ??= Keypair.random().secret()
  save(s)
  const hostKey = Keypair.fromSecret(s.hostKeys.demo)

  console.log('1. List and verify the demo host')
  // Unverified hosts are not on list_active, and a key can be registered only once, so look the demo host up by its key.
  const hostKeyArg = xdr.ScVal.scvBytes(hostKey.rawPublicKey())
  let host = (await simulateCall(server, admin.publicKey(), registry, 'host_by_key', [hostKeyArg])) as Record<string, unknown> | null
  if (!host) {
    const reg = await invoke(server, hostOwner, registry, 'register_host', [
      new Address(hostOwner.publicKey()).toScVal(),
      hostKeyArg,
      nativeToScVal(PRICE, { type: 'i128' }),
      nativeToScVal(HARDWARE, { type: 'string' }),
      xdr.ScVal.scvBytes(signHostProof(hostKey, { registry, owner: hostOwner.publicKey(), networkPassphrase: TESTNET.passphrase })),
    ])
    host = { id: Number(reg.returnValue), verified: false }
    logTx(s, `list host ${host.id} at ${stroopsToXlm(PRICE)} XLM a second`, reg.hash)
  }
  const hostId = Number(host.id)
  s.hostId = hostId
  save(s)
  if (!host.verified) {
    const v = await invoke(server, admin, registry, 'set_verified', [nativeToScVal(hostId, { type: 'u32' }), nativeToScVal(true)])
    logTx(s, `admin verifies host ${hostId} (stands in for GPU attestation)`, v.hash)
  }
  const before = (await simulateCall(server, admin.publicKey(), registry, 'get_host', [nativeToScVal(hostId, { type: 'u32' })])) as Record<string, unknown>
  const ownerBefore = await xlmBalance(hostOwner.publicKey())
  console.log(`  host ${hostId}: ${before.hardware}, ${before.jobs} jobs so far`)

  console.log('2. Start the relay and the host')
  start('relay', 'apps/relay/src/main.ts', {
    MARKET_RELAY_SECRET: relay.secret(),
    MARKET_REGISTRY: registry,
    MARKET_CHANNEL_WASM: s.wasm.channel,
    PORT: String(RELAY_PORT),
  })
  start('host', 'apps/host/src/main.ts', {
    MARKET_HOST_SECRET: hostKey.secret(),
    MARKET_RELAY_KEY: relay.publicKey(),
    MARKET_RELAY_URL: RELAY_URL,
    PORT: String(HOST_PORT),
  })
  for (let i = 0; ; i++) {
    const info = await fetch(`${RELAY_URL}/info`).then((r) => r.json() as Promise<{ hostsOnline: number }>, () => ({ hostsOnline: 0 }))
    if (info.hostsOnline > 0) break
    if (i > 240) throw new Error('host never came online at the relay')
    await sleep(500)
  }
  console.log('  relay is up and the host has announced itself')

  console.log('3. Fund a fresh session account and open a channel to the relay')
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
  const deposit = ((withdrawn - xlmToStroops('1')) / xlmToStroops('1')) * xlmToStroops('1')
  const { channel, tx: openTx } = await openChannel({ server, payer: session, payee: relay.publicKey(), deposit, channelWasmHash: s.wasm.channel })
  s.contracts.e2eChannel = channel
  save(s)
  logTx(s, `session opens channel ${channel} with ${stroopsToXlm(deposit)} XLM`, openTx)

  console.log('4. The agent rents compute')
  const agent = new MarketClient({ relayUrl: RELAY_URL, channel, key: session, server })
  const results: Record<string, RentResult> = {}
  results.primes = await agent.rentCompute({ kind: 'primes', n: 30_000_000 }, { maxSpend: '0.1' })
  show('count primes up to 30 million (max 0.1 XLM)', results.primes)
  if (results.primes.state !== 'done') throw new Error('the primes job should finish within its budget')
  results.capped = await agent.rentCompute({ kind: 'hash', input: 'market', rounds: 1_000_000_000 }, { maxSpend: '0.03' })
  show('a billion sha256 rounds with only 0.03 XLM', results.capped)
  if (results.capped.state !== 'stopped' || results.capped.seconds !== 3) throw new Error('the capped job should stop after 3 paid seconds')

  console.log('  MCP client calls the rent_compute tool on the same channel')
  const mcp = new Client({ name: 'market-e2e-agent', version: '0.1.0' })
  await mcp.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [`${ROOT}packages/mcp/bin/market-mcp.mjs`],
      env: { ...process.env, MARKET_RELAY_URL: RELAY_URL, MARKET_CHANNEL: channel, MARKET_SESSION_SECRET: session.secret(), MARKET_REGISTRY: registry, MARKET_RELAY_KEY: relay.publicKey() } as Record<string, string>,
    }),
  )
  const call = (await mcp.callTool({ name: 'rent_compute', arguments: { job: { kind: 'hash', input: 'agent', rounds: 200_000 }, max_spend: '0.02' } })) as {
    content: { text: string }[]
    isError?: boolean
  }
  await mcp.close()
  const mcpOut = JSON.parse(call.content[0].text)
  if (call.isError || mcpOut.state !== 'done') throw new Error(`MCP rent_compute failed: ${call.content[0].text}`)
  console.log(`  rent_compute via MCP: ${mcpOut.state} after ${mcpOut.seconds}s, paid ${mcpOut.spentXlm} XLM, digest ${mcpOut.output.digest.slice(0, 16)}…`)
  await agent.sync()

  if (process.env.MARKET_HOST_MODEL) {
    try {
      results.generate = await agent.rentCompute({ kind: 'generate', prompt: 'Stellar is a network that', maxTokens: 24 }, { maxSpend: '0.3' })
      show('small language model', results.generate)
    } catch (e) {
      console.log(`  language model job skipped: ${e instanceof Error ? e.message : e}`)
    }
  }

  console.log('5. Close the channel and anchor the receipts')
  const closed = await agent.close()
  if (closed.closeTx) logTx(s, `relay closes the channel at ${stroopsToXlm(BigInt(closed.total))} XLM`, closed.closeTx)
  if (closed.anchorTx) logTx(s, `relay anchors ${closed.count} receipts (root ${closed.root.slice(0, 16)}…)`, closed.anchorTx)

  console.log('6. Audit')
  const audit = await agent.audit(server, registry)
  console.log(`  ${audit.count} receipts, ${stroopsToXlm(audit.total)} XLM, root ${audit.root.slice(0, 16)}… ${audit.ok ? 'match the anchor on chain' : 'DO NOT match'}`)
  audit.problems.forEach((p) => console.log(`    problem: ${p}`))
  const after = (await simulateCall(server, admin.publicKey(), registry, 'get_host', [nativeToScVal(hostId, { type: 'u32' })])) as Record<string, unknown>
  const ownerAfter = await xlmBalance(hostOwner.publicKey())
  const chWithdrawn = await channelNumber(server, session.publicKey(), channel, 'withdrawn')
  console.log(`  registry: host ${hostId} now has ${after.jobs} jobs, ${after.seconds}s, ${stroopsToXlm(BigInt(String(after.earned)))} XLM earned`)
  console.log(`  host owner balance went from ${ownerBefore} to ${ownerAfter} XLM`)
  console.log(`  channel paid the relay ${stroopsToXlm(chWithdrawn)} XLM; the rest went back to the session account`)
  if (!audit.ok) throw new Error('audit failed')
  if (chWithdrawn !== agent.spent) throw new Error('channel withdrawn does not match what the agent signed')

  mkdirSync(`${ROOT}.market/e2e`, { recursive: true })
  writeFileSync(`${ROOT}.market/e2e/receipts.json`, JSON.stringify({ channel, relay: relay.publicKey(), registry, receipts: agent.receipts }, null, 2))
  writeFileSync(
    `${ROOT}.market/e2e/summary.json`,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        registry,
        hostId,
        session: session.publicKey(),
        channel,
        channelLink: contractLink(channel),
        jobs: Object.fromEntries(Object.entries(results).map(([k, r]) => [k, { state: r.state, seconds: r.seconds, spentXlm: r.spentXlm, output: r.output }])),
        mcp: { state: mcpOut.state, seconds: mcpOut.seconds, spentXlm: mcpOut.spentXlm },
        closed,
        audit: { ok: audit.ok, count: audit.count, total: audit.total.toString(), root: audit.root },
        txs: s.txs.slice(-20),
      },
      null,
      2,
    ),
  )
  console.log('\nEnd-to-end run passed: agent → relay → host → receipts anchored and audited on testnet.')
}

async function xlmBalance(account: string): Promise<string> {
  const res = await fetch(`${TESTNET.horizonUrl}/accounts/${account}`)
  const json = (await res.json()) as { balances?: { asset_type: string; balance: string }[] }
  return json.balances?.find((b) => b.asset_type === 'native')?.balance ?? '?'
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => {
    for (const c of children) c.kill()
  })
