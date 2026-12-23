/**
 * The demo hosts of a market, in one process: each is a host like any other,
 * with an account, a machine and prices of its own.
 *
 *   MARKET_CONTRACT       the market contract (C...)
 *   MARKET_HOSTS          the hosts as JSON: [{ "secret": "S...", "price": "0.04", "pace": 3 }, ...], each
 *                         of which has joined the market (prices as in prices.ts)
 *   MARKET_HOST_MODEL     optional model for text generation (needs @huggingface/transformers)
 *   MARKET_HOST_MAX_JOBS  jobs each takes on at once (default 3)
 */
import { Keypair } from '@stellar/stellar-sdk'
import { envInt, envOr, MarketContract, requireEnv, rpcServer, xlmToStroops } from '@market/core'
import type { HostAgent } from './agent.ts'
import { startHost } from './run.ts'

const market = new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT'))
const model = envOr('MARKET_HOST_MODEL', '') || undefined
const maxJobs = envInt('MARKET_HOST_MAX_JOBS', 3, { min: 1 })
const hosts: HostAgent[] = []
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    for (const h of hosts) h.stop()
    process.exit(0)
  })
}
// One after the other: the first one to need a model downloads it, and the rest find it there.
for (const { secret, price, pace } of JSON.parse(requireEnv('MARKET_HOSTS')) as { secret: string; price: string; pace?: number }[]) {
  const key = Keypair.fromSecret(secret)
  const log = (message: string) => console.log(`${key.publicKey().slice(0, 5)}: ${message}`)
  // Visitors try small jobs with large budgets, and it is play money, so these hosts risk more for less than others would.
  hosts.push(await startHost({ key, market, price, pace, model, maxJobs, maxDeposit: xlmToStroops('20'), maxDepositRatio: 50, log }))
}
console.log(`${hosts.length} hosts are looking for work`)
