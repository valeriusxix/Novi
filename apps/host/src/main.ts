/**
 * Demo host.
 *
 *   MARKET_HOST_SECRET   host signing key (S...), the key listed in the registry
 *   MARKET_RELAY_KEY     relay public key (G...); only requests it signs are served
 *   MARKET_RELAY_URL     relay to announce to, e.g. http://127.0.0.1:8787 (optional)
 *   MARKET_HOST_URL      URL the relay should use to reach this host
 *   MARKET_HOST_MODEL    Hugging Face model id for `generate` jobs (needs @huggingface/transformers);
 *                       loaded at start. Without it, only the other kinds run.
 *   MARKET_HOST_MAX_JOBS jobs that may run at once (default 4)
 *   PORT                default 8788
 */
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { AUTH_HEADER, envInt, envOr, requireEnv, signRequest } from '../../../packages/core/src/index.ts'
import { keepAnnounced } from './announce.ts'
import { Host } from './host.ts'
import { hostHttp } from './http.ts'

const key = Keypair.fromSecret(requireEnv('MARKET_HOST_SECRET'))
const relayKey = requireEnv('MARKET_RELAY_KEY')
if (!StrKey.isValidEd25519PublicKey(relayKey)) throw new Error('MARKET_RELAY_KEY must be a public key (G...)')
const port = envInt('PORT', 8788, { min: 1, max: 65_535 })
const selfUrl = envOr('MARKET_HOST_URL', `http://127.0.0.1:${port}`)
const relayUrl = envOr('MARKET_RELAY_URL', '').replace(/\/+$/, '')
const host = new Host({ key, model: envOr('MARKET_HOST_MODEL', ''), maxJobs: envInt('MARKET_HOST_MAX_JOBS', 4, { min: 1 }) })
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    host.close() // or the jobs would run on without it
    process.exit(0)
  })
}

if (host.model) {
  console.log(`loading ${host.model} for generate jobs…`)
  await host.prewarm().then(
    () => console.log('model ready'),
    (e) => console.error(`model not available, so no generate jobs: ${e instanceof Error ? e.message : e}`),
  )
}

const server = hostHttp(host, relayKey)
await new Promise<void>((resolve, reject) => {
  server.once('error', reject)
  server.listen(port, '127.0.0.1', resolve)
})
console.log(`market host ${key.publicKey()} on ${selfUrl}`)
if (relayUrl) keepAnnounced(announce)

/** Tell the relay where to reach this host. The relay checks the key against the registry. */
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
