import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { auditReceipts, signCommitment, signRequest, AUTH_HEADER, TESTNET, XLM_SAC_TESTNET, xlmToStroops, receiptsRoot } from '../../../packages/core/src/index.ts'
import { MarketClient } from '../../../packages/sdk/src/index.ts'
import { Host } from '../../host/src/host.ts'
import { hostHttp } from '../../host/src/http.ts'
import type { HostInfo, RelayChain } from './chain.ts'
import { relayHttp } from './http.ts'
import { Relay } from './relay.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

/** The whole agent -> relay -> host flow over real HTTP, with the chain faked. */

const PRICE = xlmToStroops('0.01')
const relayKey = Keypair.random()
const hostKey = Keypair.random()
const sessionKey = Keypair.random()
const owner = Keypair.random().publicKey()
const channel = StrKey.encodeContract(randomBytes(32))
const CHANNEL_WASM = 'ab'.repeat(32)

const calls: string[] = []
const chain: RelayChain = {
  async readChannel(id) {
    return {
      channel: id,
      token: XLM_SAC_TESTNET,
      from: sessionKey.publicKey(),
      to: relayKey.publicKey(),
      commitmentKey: sessionKey.publicKey(),
      refundWaitingPeriod: 120,
      withdrawn: 0n,
      deposited: xlmToStroops('1'),
      wasmHash: CHANNEL_WASM,
    }
  },
  async activeHosts(): Promise<HostInfo[]> {
    return [{ id: 0, owner, hostKey: hostKey.publicKey(), pricePerSec: PRICE, hardware: 'test cpu', verified: true }]
  },
  async recordJob(hostId, seconds, paid, onSigned) {
    await onSigned({ hash: 'tx-record', maxTime: 0 })
    calls.push(`record ${hostId} ${seconds} ${paid}`)
    return 'tx-record'
  },
  async payHost(to, amount, onSigned) {
    await onSigned({ hash: 'tx-pay', maxTime: 0 })
    calls.push(`pay ${to === owner ? 'owner' : to} ${amount}`)
    return 'tx-pay'
  },
  async txOutcome() {
    return 'success'
  },
  async closeChannel(id, amount) {
    calls.push(`close ${amount}`)
    return 'tx-close'
  },
  async settleChannel(id, amount) {
    calls.push(`settle ${amount}`)
    return 'tx-settle'
  },
  async anchorReceipts(id, root, count, total) {
    calls.push(`anchor ${root.toString('hex')} ${count} ${total}`)
    return 'tx-anchor'
  },
  async readAnchor() {
    return undefined
  },
  async extendChannel() {
    return 'tx-extend'
  },
}

let host: Host
let relay: Relay
let hostSrv: Server
let relaySrv: Server
let relayUrl = ''
let client: MarketClient

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)))

beforeAll(async () => {
  host = new Host({ key: hostKey, graceMs: 1000 })
  hostSrv = hostHttp(host, relayKey.publicKey())
  const hostUrl = await listen(hostSrv)
  relay = new Relay({
    key: relayKey,
    chain,
    token: XLM_SAC_TESTNET,
    passphrase: TESTNET.passphrase,
    channelWasmHash: CHANNEL_WASM,
    allowPrivateHosts: true, // the host in this test is on 127.0.0.1
    log: () => undefined,
  })
  relaySrv = relayHttp(relay)
  relayUrl = await listen(relaySrv)
  await relay.announce(hostKey.publicKey(), hostUrl)
  client = new MarketClient({ relayUrl, channel, key: sessionKey, relayKey: relayKey.publicKey() })
})

afterAll(() => {
  host.close()
  hostSrv.close()
  relaySrv.close()
})

describe('rent_compute flow', () => {
  it('runs a short job, pays one second and returns a checked receipt', async () => {
    const r = await client.rentCompute({ kind: 'primes', n: 100_000 }, { maxSpend: '0.05' })
    expect(r.state).toBe('done')
    expect(r.output).toEqual({ n: 100_000, primes: 9592 })
    expect(r.seconds).toBe(1)
    expect(BigInt(r.spent)).toBe(PRICE)
    expect(r.receipt.receipt.cumulative).toBe(PRICE.toString())
  })

  it('stops a long job when max_spend runs out', async () => {
    const r = await client.rentCompute({ kind: 'hash', input: 'market', rounds: 1_000_000_000 }, { maxSpend: '0.02' })
    expect(r.state).toBe('stopped')
    expect(r.seconds).toBe(2)
    expect(BigInt(r.spent)).toBe(2n * PRICE)
    expect(client.spent).toBe(3n * PRICE)
  }, 20_000)

  it('refuses requests not signed by the channel key', async () => {
    const stranger = Keypair.random()
    const body = JSON.stringify({ channel, spec: { kind: 'primes', n: 10 } })
    const res = await fetch(`${relayUrl}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [AUTH_HEADER]: signRequest(stranger, relayKey.publicKey(), 'POST', '/jobs', body) },
      body,
    })
    expect(res.status).toBe(401)
  })

  it('refuses a voucher that skips ahead', async () => {
    const signer = sessionKey.publicKey()
    const job = await relay.createJob(channel, signer, { kind: 'primes', n: 10 })
    expect(job.cumulative).toBe((3n * PRICE).toString())
    // Sign for two seconds at once: the relay wants exactly one more second.
    const amount = 5n * PRICE
    const skip = relay.pay(job.jobId, signer, amount, signCommitment(sessionKey, channel, amount, TESTNET.passphrase))
    await expect(skip).rejects.toMatchObject({ status: 400, message: /voucher must be for cumulative/ })
  })

  it('a restarted client picks up from the relay', async () => {
    const fresh = new MarketClient({ relayUrl, channel, key: sessionKey, relayKey: relayKey.publicKey() })
    await fresh.sync()
    expect(fresh.spent).toBe(3n * PRICE)
    expect(fresh.receipts).toHaveLength(2)
  })

  it('the MCP rent_compute tool runs a job on the same channel', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [new URL('../../../packages/mcp/bin/market-mcp.mjs', import.meta.url).pathname],
      env: {
        ...process.env,
        MARKET_RELAY_URL: relayUrl,
        MARKET_CHANNEL: channel,
        MARKET_SESSION_SECRET: sessionKey.secret(),
        MARKET_RELAY_KEY: relayKey.publicKey(),
        // An optional variable left empty in an MCP config must not stop the server.
        MARKET_RPC_URL: '',
      } as Record<string, string>,
    })
    const mcp = new Client({ name: 'test-agent', version: '0.0.0' })
    await mcp.connect(transport)
    const tools = await mcp.listTools()
    expect(tools.tools.map((t) => t.name)).toContain('rent_compute')
    const res = (await mcp.callTool({ name: 'rent_compute', arguments: { job: { kind: 'primes', n: 1000 }, max_spend: '0.01' } })) as {
      content: { text: string }[]
      isError?: boolean
    }
    await mcp.close()
    expect(res.isError).toBeFalsy()
    const out = JSON.parse(res.content[0].text)
    expect(out.state).toBe('done')
    expect(out.output).toEqual({ n: 1000, primes: 168 })
    expect(out.spentXlm).toBe('0.01')
    await client.sync() // pick up the receipt the MCP session got
    expect(client.spent).toBe(4n * PRICE)
  }, 30_000)

  it('pays the host, closes the channel and anchors a root the receipts match', async () => {
    const closed = await client.close()
    expect(calls).toContain(`record 0 1 ${PRICE}`)
    expect(calls).toContain(`pay owner ${2n * PRICE}`)
    expect(calls).toContain(`close ${4n * PRICE}`)
    const root = receiptsRoot(client.receipts.map((r) => r.receipt)).toString('hex')
    expect(closed.root).toBe(root)
    expect(calls).toContain(`anchor ${root} 3 ${4n * PRICE}`)
    const audit = auditReceipts(client.receipts, { relay: relayKey.publicKey(), channel, expectedRoot: closed.root })
    expect(audit.ok).toBe(true)
    expect(audit.total).toBe(4n * PRICE)
  })
})
