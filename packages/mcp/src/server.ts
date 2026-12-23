/**
 * MCP server: gives any MCP-capable agent a `rent_compute` tool.
 *
 *   MARKET_RELAY_URL       relay to rent through
 *   MARKET_CHANNEL         the agent's one-way channel (C...), funded from the private pool
 *   MARKET_SESSION_SECRET  the channel's commitment key (S...); signs one voucher per second
 *   MARKET_CONTRACT        the market contract (C...)
 *   MARKET_RPC_URL         Soroban RPC (optional, defaults to testnet; empty means unset)
 *   MARKET_RELAY_KEY       the relay's public key (G..., optional). Without it the relay's
 *                         key is taken from the channel's payee on chain.
 *
 * Limits the owner sets, which the agent cannot change (XLM; defaults in brackets):
 *   MARKET_MAX_PER_JOB        most one rent_compute call may spend (0.5)
 *   MARKET_MAX_TOTAL          most this server spends in all, across calls (2)
 *   MARKET_MAX_PRICE_PER_SEC  most it pays for one second of compute (0.05)
 *   MARKET_ALLOW_HTTP         "true" to allow a plain http:// relay that is not on this machine
 *
 * Runs over stdio, for example in an MCP client config:
 *   { "command": "npx", "args": ["market-mcp"], "env": { ... } }
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js'
import { Keypair } from '@stellar/stellar-sdk'
import { z } from 'zod'
import { envOr, JOB_LIMITS, requireEnv, rpcServer, stroopsToXlm, xlmToStroops } from '../../core/src/index.ts'
import { MarketClient, type JobSpec, type JobStatus } from '../../sdk/src/index.ts'

// The model picks max_spend on each call, so these are the limits that hold whatever it picks.
const maxPerJob = xlmToStroops(envOr('MARKET_MAX_PER_JOB', '0.5'))
const maxTotal = xlmToStroops(envOr('MARKET_MAX_TOTAL', '2'))
const maxPricePerSec = envOr('MARKET_MAX_PRICE_PER_SEC', '0.05')
// The client asks the relay where the channel is when it needs to, so nothing has to happen first.
const client = new MarketClient({
  relayUrl: requireEnv('MARKET_RELAY_URL'),
  channel: requireEnv('MARKET_CHANNEL'),
  market: requireEnv('MARKET_CONTRACT'),
  key: Keypair.fromSecret(requireEnv('MARKET_SESSION_SECRET')),
  // Reads the channel on chain: its payee (the relay's key) and what it has paid out.
  server: rpcServer(),
  relayKey: envOr('MARKET_RELAY_KEY', '') || undefined,
  allowHttp: envOr('MARKET_ALLOW_HTTP', '') === 'true',
  maxPricePerSec,
})
let spentHere = 0n

const job = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('primes'), n: z.number().int().min(2).max(JOB_LIMITS.primesMax).describe('Count the primes up to n') }),
  z.object({
    kind: z.literal('hash'),
    input: z.string().max(JOB_LIMITS.inputMax),
    rounds: z.number().int().min(1).max(JOB_LIMITS.hashRoundsMax).describe('Number of chained sha256 rounds'),
  }),
  z.object({
    kind: z.literal('generate'),
    prompt: z.string().min(1).max(JOB_LIMITS.inputMax),
    maxTokens: z.number().int().min(1).max(JOB_LIMITS.maxTokensMax),
  }),
])

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>

/** Tell a client that asked for it how a long call is getting on, which also keeps it from giving up. */
function reporter({ _meta, sendNotification }: Extra): (message: string) => void {
  const progressToken = _meta?.progressToken
  let progress = 0
  return (message) => {
    if (progressToken === undefined) return
    sendNotification({ method: 'notifications/progress', params: { progressToken, progress: ++progress, message } }).catch(() => undefined)
  }
}

const text = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] })
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Run a tool and answer with what it returns, or with its error in a form the agent can read. */
const answer = <A>(fn: (args: A, extra: Extra) => Promise<unknown>) => async (args: A, extra: Extra) => {
  try {
    return text(await fn(args, extra))
  } catch (e) {
    return { ...text({ error: errorText(e) }), isError: true }
  }
}

const server = new McpServer({ name: 'market', version: '0.1.0' })

server.registerTool(
  'rent_compute',
  {
    title: 'Rent compute privately',
    description:
      'Put a job up for auction among compute hosts and run it on the one that wins. Hosts send sealed prices, and the cheapest wins; ' +
      'finding a host takes about 40 seconds. You pay per second from a private Stellar payment channel, and no host learns who you are. ' +
      'Payment stops, and the job with it, once max_spend is reached. A job that failed is not charged. ' +
      'Returns the output, seconds billed, XLM spent, the auction it was sold in and a relay-signed receipt. ' +
      `The owner caps each job at ${stroopsToXlm(maxPerJob)} XLM and all jobs together at ${stroopsToXlm(maxTotal)} XLM.`,
    inputSchema: {
      job: job.describe('The job: {kind:"primes",n} | {kind:"hash",input,rounds} | {kind:"generate",prompt,maxTokens}'),
      max_spend: z.string().regex(/^\d+(\.\d{1,7})?$/).describe('Most XLM to spend on this job, e.g. "0.05". Hosts do not see it.'),
      max_price_per_sec: z.string().regex(/^\d+(\.\d{1,7})?$/).optional().describe(`Most XLM to pay per second. Hosts see it and bid below it. Default and upper limit: ${maxPricePerSec}`),
      max_seconds: z.number().int().min(1).max(3600).optional().describe('Longest the job may run. Hosts see it too. Default 60.'),
    },
  },
  answer(async ({ job, max_spend, max_price_per_sec, max_seconds }: { job: JobSpec; max_spend: string; max_price_per_sec?: string; max_seconds?: number }, extra) => {
    const asked = xlmToStroops(max_spend)
    if (asked > maxPerJob) throw new Error(`max_spend ${max_spend} XLM is more than the ${stroopsToXlm(maxPerJob)} XLM the owner allows per job`)
    if (spentHere + asked > maxTotal)
      throw new Error(`this job could take the total past the ${stroopsToXlm(maxTotal)} XLM the owner allows (${stroopsToXlm(spentHere)} XLM spent so far)`)
    // Count what the channel paid even when the call ends in an error part way through.
    const before = client.spent
    const report = reporter(extra)
    const onStatus = (st: JobStatus) =>
      report(st.state === 'bidding' ? 'hosts are bidding' : st.state === 'running' ? `running on host ${st.hostId}, ${st.paidSeconds} s paid` : st.state)
    let r
    try {
      r = await client.rentCompute(job, { maxSpend: asked, maxPricePerSec: max_price_per_sec, maxSeconds: max_seconds, onStatus })
    } finally {
      if (client.spent > before) spentHere += client.spent - before
    }
    return {
      state: r.state,
      output: r.output ?? null,
      stopReason: r.stopReason ?? null,
      seconds: r.seconds,
      spentXlm: r.spentXlm,
      pricePerSecXlm: r.pricePerSecXlm,
      auction: r.auction,
      hostId: r.hostId,
      channelSpentXlm: stroopsToXlm(client.spent),
      receipt: r.receipt,
    }
  }),
)

server.registerTool(
  'compute_receipts',
  {
    title: 'Show compute receipts',
    description: 'List the relay-signed receipts for the jobs this channel was charged for, and the total spent so far.',
    inputSchema: {},
  },
  answer(async () => {
    // What this session has seen itself is worth showing even while the relay cannot be asked.
    const note = await client.sync().then(
      () => undefined,
      (e) => `could not check with the relay, so this may be incomplete: ${errorText(e)}`,
    )
    return { channel: client.channel, spentXlm: stroopsToXlm(client.spent), receipts: client.receipts, note }
  }),
)

server.registerTool(
  'close_compute_channel',
  {
    title: 'Close the payment channel',
    description:
      'Ask the relay to close the channel at the last paid second (the rest is refunded to the channel owner) and anchor the receipts on chain. ' +
      'Then checks the receipts against the on-chain anchor. Safe to call again. If the relay cannot be reached, use reclaim_deposit.',
    inputSchema: {},
  },
  answer(async () => {
    const closed = await client.close()
    // The channel is closed by now, so a failed check must not look like a failed close.
    const audit = await client.audit().then(
      (a) => ({ ok: a.ok, count: a.count, total: a.total.toString(), problems: a.problems }),
      (e) => ({ error: `the receipts could not be checked: ${errorText(e)}` }),
    )
    return { closed, audit }
  }),
)

server.registerTool(
  'reclaim_deposit',
  {
    title: 'Take the deposit back without the relay',
    description:
      'Only for when the relay is gone or close_compute_channel keeps failing. The first call starts the wait the channel contract asks for (about 10 minutes, ' +
      'in which the relay can still collect what it was paid). Call it again after that and the balance goes back to the account that opened the channel.',
    inputSchema: {},
  },
  answer(async () => {
    const step = await client.reclaim()
    if (step.state === 'refunded') return { ...step, message: 'The balance is back with the account that opened the channel.' }
    return { ...step, message: `The wait has started. Call this again in about ${Math.ceil((step.waitSeconds ?? 0) / 60)} minutes to get the balance back.` }
  }),
)

await server.connect(new StdioServerTransport())
