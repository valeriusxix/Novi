/**
 * Relay and demo hosts in one process, for hosting the public testnet demo on a
 * single small server. The relay listens on all interfaces at PORT with CORS on,
 * so the site can call it from the browser. The hosts only listen on 127.0.0.1,
 * so they are reachable through the relay alone, and they are the only hosts with
 * a private address that this relay will talk to. Each has a key and a price of
 * its own, and bids through the chain like any other host.
 *
 * Takes the settings listed in run.ts, and:
 *
 *   MARKET_HOSTS            the hosts as JSON: [{ "secret": "S...", "price": "0.004" }, ...], with each
 *                           one's key as registered in the market and its price (as in apps/host/src/prices.ts)
 *   MARKET_STATE_DIR        default: the disk (volume) attached to the service on Railway, if there is
 *                           one, and otherwise "none", because files elsewhere are gone after a deploy.
 *                           Without a folder the relay collects vouchers sooner, and before it stops.
 *   MARKET_CLIENT_IP_HEADER default on Railway: x-real-ip, which its proxy sets
 *   MARKET_MAX_JOB_SECONDS  default 60
 *   MARKET_MAX_ACTIVE_JOBS  default 3
 *   MARKET_HOST_MODEL       optional model for generate jobs (needs @huggingface/transformers)
 */
import { Keypair } from '@stellar/stellar-sdk'
import { envOr, MarketContract, requireEnv, rpcServer } from '../../../packages/core/src/index.ts'
import { keepAnnounced } from '../../host/src/announce.ts'
import { startHost } from '../../host/src/run.ts'
import { startRelay } from './run.ts'

const relayKey = Keypair.fromSecret(requireEnv('MARKET_RELAY_SECRET')).publicKey()
const market = new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT'))
const wanted = JSON.parse(requireEnv('MARKET_HOSTS')) as { secret: string; price: string }[]

// One after the other: the first one to need a model downloads it, and the rest find it there.
const hosts: ({ key: Keypair } & Awaited<ReturnType<typeof startHost>>)[] = []
for (const { secret, price } of wanted) {
  const key = Keypair.fromSecret(secret)
  const log = (msg: string) => console.log(`[${key.publicKey().slice(0, 6)}] ${msg}`)
  hosts.push({ key, ...(await startHost({ key, market, relayKey, price, port: 0, model: envOr('MARKET_HOST_MODEL', ''), maxJobs: 2, log })) })
}

const onRailway = envOr('RAILWAY_ENVIRONMENT_ID', '') !== ''
const { relay } = await startRelay({
  address: '0.0.0.0',
  cors: true,
  allowPrivateHosts: hosts.map((h) => h.url),
  defaults: {
    stateDir: envOr('RAILWAY_VOLUME_MOUNT_PATH', 'none'),
    maxActiveJobs: 3,
    maxJobSeconds: 60,
    clientIpHeader: onRailway ? 'x-real-ip' : undefined,
  },
  info: { generate: hosts.some((h) => h.host.kinds.includes('generate')) },
  onStop: () => hosts.forEach((h) => h.stop()),
})

// The list of hosts is read over RPC, so this may take a few tries.
for (const { key, url } of hosts) keepAnnounced(async () => `host ${(await relay.announce(key.publicKey(), url)).id}`)
