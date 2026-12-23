/**
 * A host that bids for jobs in the market and does the ones it wins, by itself.
 *
 *   MARKET_HOST_SECRET    the host's account (S...). It signs bids and results, puts up the
 *                         deposits, pays its own fees and is paid, so it needs some XLM. To join, it
 *                         also puts up the market's bond, which it has back after its first good jobs.
 *   MARKET_CONTRACT       the market contract (C...)
 *   MARKET_HOST_NAME      name to join the market with, the first time (default "Host")
 *   MARKET_HOST_HARDWARE  what it runs on, for all to see (default "Unknown")
 *   MARKET_HOST_PRICE     XLM for each core-second of work (default 0.05), or a price for each
 *                         kind of work it wants: primes=0.04,hash=0.085
 *   MARKET_HOST_PACE      seconds it promises for each core-second (default 3)
 *   MARKET_HOST_MODEL     Hugging Face model id for text generation (needs @huggingface/transformers)
 *   MARKET_HOST_MAX_JOBS  jobs it takes on at once (default 2)
 *   MARKET_HOST_MAX_DEPOSIT        the most it puts up as a deposit for one job, in XLM (default 5)
 *   MARKET_HOST_MAX_DEPOSIT_RATIO  and for each XLM that it asks (default 10)
 */
import { Keypair } from '@stellar/stellar-sdk'
import { envInt, envOr, MarketContract, requireEnv, rpcServer, xlmToStroops } from '@market/core'
import { HostClient } from '@market/sdk'
import { startHost } from './run.ts'

const key = Keypair.fromSecret(requireEnv('MARKET_HOST_SECRET'))
const market = new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT'))
const client = new HostClient({ market, key })
const me = await client.me()
const id = me?.id ?? (await client.register(envOr('MARKET_HOST_NAME', 'Host'), envOr('MARKET_HOST_HARDWARE', 'Unknown'))).id
console.log(`host ${id} (${key.publicKey()})`)

const agent = await startHost({
  key,
  market,
  price: envOr('MARKET_HOST_PRICE', '0.05'),
  pace: envInt('MARKET_HOST_PACE', 3, { min: 1, max: 1000 }),
  model: envOr('MARKET_HOST_MODEL', '') || undefined,
  maxJobs: envInt('MARKET_HOST_MAX_JOBS', 2, { min: 1 }),
  maxDeposit: xlmToStroops(envOr('MARKET_HOST_MAX_DEPOSIT', '5')),
  maxDepositRatio: envInt('MARKET_HOST_MAX_DEPOSIT_RATIO', 10, { min: 1 }),
})
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    agent.stop()
    process.exit(0)
  })
}
