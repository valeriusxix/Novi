import { Keypair } from '@stellar/stellar-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AUTH_HEADER, receiptsRoot, signRequest, TESTNET, XLM_SAC_TESTNET } from '../../../packages/core/src/index.ts'
import { MarketClient } from '../../../packages/sdk/src/index.ts'
import { Host } from '../../host/src/host.ts'
import { hostHttp } from '../../host/src/http.ts'
import { relayHttp } from './http.ts'
import { Relay } from './relay.ts'
import { AUCTIONS, CHANNEL_WASM, fakeChain, hostKey, listen, NO_BIDDER, ORDER, PRICE, RELAY, relayKey, startJob, voucher } from './testkit.ts'

/** The whole agent -> relay -> host flow over real HTTP, with the chain faked. */

const { chain, calls, open, auctions } = fakeChain()
const { id: channel, key, market } = open()
const host = new Host({ key: hostKey, graceMs: 1000 })
const newClient = () => new MarketClient({ relayUrl, channel, key, market, relayKey: RELAY, maxPricePerSec: PRICE })
let relay: Relay
let relayUrl = ''
let client: MarketClient

beforeAll(async () => {
  // Bidding, and checking a job against its auction, is in apps/host/src/bidder.test.ts.
  const hostUrl = await listen(hostHttp(host, RELAY, NO_BIDDER))
  relay = new Relay({
    key: relayKey,
    chain,
    auctions: AUCTIONS,
    token: XLM_SAC_TESTNET,
    passphrase: TESTNET.passphrase,
    channelWasmHash: CHANNEL_WASM,
    allowPrivateHosts: true, // the host in this test is on 127.0.0.1
    log: () => undefined,
  })
  relayUrl = await listen(relayHttp(relay))
  await relay.announce(hostKey.publicKey(), hostUrl)
  client = newClient()
})

afterAll(() => host.close())

describe('rent_compute flow', () => {
  it('runs a short job, pays one second and returns a checked receipt', async () => {
    const r = await client.rentCompute({ kind: 'primes', n: 100_000 }, { maxSpend: '0.05' })
    expect(r.state).toBe('done')
    expect(r.output).toEqual({ n: 100_000, primes: 9592 })
    expect(r.seconds).toBe(1)
    expect(BigInt(r.spent)).toBe(PRICE)
    expect(r.receipt.receipt.cumulative).toBe(PRICE.toString())
    // What the chain shows of the job: a salted hash, and what it was sold for.
    expect(auctions[r.auction]).toMatchObject({ kind: 'primes', job: r.receipt.receipt.jobHash, maxPrice: PRICE, winner: r.hostId, price: PRICE })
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
    const body = JSON.stringify({ channel, ...ORDER })
    const res = await fetch(`${relayUrl}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [AUTH_HEADER]: signRequest(stranger, RELAY, 'POST', '/jobs', body) },
      body,
    })
    expect(res.status).toBe(401)
  })

  it('refuses a voucher that skips ahead', async () => {
    const signer = key.publicKey()
    const job = await startJob(relay, channel, signer)
    expect(job.cumulative).toBe((3n * PRICE).toString())
    // Sign for two seconds at once: the relay wants exactly one more second.
    const amount = 5n * PRICE
    const skip = relay.pay(job.jobId, signer, amount, voucher(key, channel, amount))
    await expect(skip).rejects.toMatchObject({ status: 400, message: /voucher must be for cumulative/ })
  })

  it('a restarted client picks up from the relay', async () => {
    const fresh = newClient()
    await fresh.sync()
    expect(fresh.spent).toBe(3n * PRICE)
    expect(fresh.receipts).toHaveLength(2)
  })

  it('the MCP server starts, offers its tools and keeps to its owner\'s limits', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [new URL('../../../packages/mcp/bin/market-mcp.mjs', import.meta.url).pathname],
      env: {
        ...process.env,
        MARKET_RELAY_URL: relayUrl,
        MARKET_CHANNEL: channel,
        MARKET_CONTRACT: AUCTIONS.market,
        MARKET_SESSION_SECRET: key.secret(),
        MARKET_RELAY_KEY: RELAY,
        // An optional variable left empty in an MCP config must not stop the server.
        MARKET_RPC_URL: '',
      } as Record<string, string>,
    })
    const mcp = new Client({ name: 'test-agent', version: '0.0.0' })
    await mcp.connect(transport)
    const tools = await mcp.listTools()
    expect(tools.tools.map((t) => t.name).sort()).toEqual(['close_compute_channel', 'compute_receipts', 'reclaim_deposit', 'rent_compute'])
    const rent = async (args: Record<string, unknown>) => {
      const res = (await mcp.callTool({ name: 'rent_compute', arguments: { job: { kind: 'primes', n: 1000 }, ...args } })) as { content: { text: string }[]; isError?: boolean }
      return { failed: res.isError, text: res.content[0].text }
    }
    expect(await rent({ max_spend: '3' })).toMatchObject({ failed: true, text: expect.stringContaining('more than the 0.5 XLM the owner allows per job') })
    expect(await rent({ max_spend: '0.4', max_price_per_sec: '0.06' })).toMatchObject({ failed: true, text: expect.stringContaining('at most 0.05 XLM a second') })
    // `npm run local` has it rent for real.
    await mcp.close()
  }, 30_000)

  it('pays the host, closes the channel and anchors a root the receipts match', async () => {
    const closed = await client.close()
    const root = receiptsRoot(client.receipts.map((r) => r.receipt)).toString('hex')
    expect(closed).toMatchObject({ root, count: 2, total: (3n * PRICE).toString() })
    // The job from before that nobody paid for ends with nothing to pay.
    expect([...calls].sort()).toEqual([`anchor 2 ${3n * PRICE}`, `close ${3n * PRICE}`, `pay ${PRICE}`, `pay ${2n * PRICE}`, 'unpaid 2'])
    expect(await client.audit()).toMatchObject({ ok: true, problems: [], total: 3n * PRICE, unfinished: false })
  })

  it('an audit finds a job that the chain tells otherwise', async () => {
    const [first, second] = client.receipts.map((r) => auctions[r.receipt.auction])
    Object.assign(first, { seconds: 4 })
    Object.assign(second, { winner: 1 })
    const { ok, problems } = await client.audit()
    expect(ok).toBe(false)
    expect(problems).toEqual([expect.stringContaining('the host was paid for 4 seconds'), expect.stringContaining('shows another job, host or price')])
  })
})
