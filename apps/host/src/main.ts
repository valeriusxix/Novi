/**
 * A compute host. It bids for jobs in the market and runs the ones it wins.
 *
 *   MARKET_HOST_SECRET   host key (S...), as registered in the market. Its account pays the fees
 *                        for its bids, so it needs a little XLM. Earnings go to the host's owner.
 *   MARKET_CONTRACT      market contract id (C...)
 *   MARKET_HOST_PRICE    what a second of work costs you, in XLM (default 0.005), or a price for each
 *                        kind of work you want: primes=0.004,hash=0.0085
 *   MARKET_RELAY_KEY     relay public key (G...); only requests it signs are served
 *   MARKET_RELAY_URL     relay to announce to, e.g. http://127.0.0.1:8787 (optional)
 *   MARKET_HOST_URL      URL the relay should use to reach this host
 *   MARKET_HOST_MODEL    Hugging Face model id for `generate` jobs (needs @huggingface/transformers);
 *                        loaded at start. Without it, only the other kinds run.
 *   MARKET_HOST_MAX_JOBS jobs that may run at once (default 4)
 *   PORT                 default 8788
 */
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { AUTH_HEADER, envInt, envOr, MarketContract, requireEnv, rpcServer, signRequest } from '../../../packages/core/src/index.ts'
import { keepAnnounced } from './announce.ts'
import { startHost } from './run.ts'

const key = Keypair.fromSecret(requireEnv('MARKET_HOST_SECRET'))
const relayKey = requireEnv('MARKET_RELAY_KEY')
if (!StrKey.isValidEd25519PublicKey(relayKey)) throw new Error('MARKET_RELAY_KEY must be a public key (G...)')
const relayUrl = envOr('MARKET_RELAY_URL', '').replace(/\/+$/, '')

const { url, stop } = await startHost({
  key,
  relayKey,
  market: new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT')),
  price: envOr('MARKET_HOST_PRICE', '0.005'),
  port: envInt('PORT', 8788, { min: 1, max: 65_535 }),
  model: envOr('MARKET_HOST_MODEL', ''),
  maxJobs: envInt('MARKET_HOST_MAX_JOBS', 4, { min: 1 }),
})
const selfUrl = envOr('MARKET_HOST_URL', url)
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    stop()
    process.exit(0)
  })
}
console.log(`market host ${key.publicKey()} on ${selfUrl}`)
if (relayUrl) keepAnnounced(announce)

/** Tell the relay where to reach this host. The relay checks the key against the market. */
async function announce(): Promise<string> {
  const body = JSON.stringify({ url: selfUrl })
  const r = await fetch(`${relayUrl}/hosts/announce`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [AUTH_HEADER]: signRequest(key, relayKey, 'POST', '/hosts/announce', body) },
    body,
    signal: AbortSignal.timeout(20_000),
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 300)}`)
  return text
}
