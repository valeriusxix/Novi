/**
 * Relay and demo host in one process, for hosting the public testnet demo on a
 * single small server (see railway.json). The relay listens on all interfaces at
 * PORT with CORS on, so the dashboard's Rent page can call it from the browser.
 * The host only listens on 127.0.0.1, so it is reachable through the relay alone,
 * and it is the only host with a private address that this relay will talk to.
 *
 * Takes the settings listed in run.ts, and:
 *
 *   MARKET_STATE_DIR        default: the disk (volume) attached to the service on Railway, if there is
 *                          one, and otherwise "none", because files elsewhere are gone after a deploy.
 *                          Without a folder the relay collects vouchers sooner, and before it stops.
 *   MARKET_CLIENT_IP_HEADER default on Railway: x-real-ip, which its proxy sets
 *   MARKET_MAX_JOB_SECONDS  default 60
 *   MARKET_MAX_ACTIVE_JOBS  default 3
 *   MARKET_HOST_SECRET      host signing key (S...), the key listed in the registry
 *   MARKET_HOST_MODEL       optional model for generate jobs (needs @huggingface/transformers)
 *   MARKET_HOST_PORT        default 8788
 */
import { Keypair } from '@stellar/stellar-sdk'
import { envInt, envOr, requireEnv } from '../../../packages/core/src/index.ts'
import { keepAnnounced } from '../../host/src/announce.ts'
import { Host } from '../../host/src/host.ts'
import { hostHttp } from '../../host/src/http.ts'
import { startRelay } from './run.ts'

const relayKey = Keypair.fromSecret(requireEnv('MARKET_RELAY_SECRET')).publicKey()
const hostKey = Keypair.fromSecret(requireEnv('MARKET_HOST_SECRET'))
const hostPort = envInt('MARKET_HOST_PORT', 8788, { min: 1, max: 65_535 })
const hostUrl = `http://127.0.0.1:${hostPort}`
const maxActiveJobs = 3

const host = new Host({ key: hostKey, model: envOr('MARKET_HOST_MODEL', ''), maxJobs: envInt('MARKET_MAX_ACTIVE_JOBS', maxActiveJobs, { min: 1 }) })
if (host.model) {
  console.log(`loading ${host.model} for generate jobs…`)
  await host.prewarm().then(
    () => console.log('model ready'),
    (e) => console.error(`model not available, so no generate jobs: ${e instanceof Error ? e.message : e}`),
  )
}
const hostServer = hostHttp(host, relayKey)
await new Promise<void>((resolve, reject) => {
  hostServer.once('error', reject)
  hostServer.listen(hostPort, '127.0.0.1', resolve)
})
console.log(`market host ${hostKey.publicKey()} on ${hostUrl}`)

const onRailway = envOr('RAILWAY_ENVIRONMENT_ID', '') !== ''
const { relay } = await startRelay({
  address: '0.0.0.0',
  cors: true,
  allowPrivateHosts: [hostUrl],
  defaults: {
    stateDir: envOr('RAILWAY_VOLUME_MOUNT_PATH', 'none'),
    maxActiveJobs,
    maxJobSeconds: 60,
    clientIpHeader: onRailway ? 'x-real-ip' : undefined,
  },
  info: { generate: host.kinds.includes('generate') },
  onStop: () => host.close(),
})

// The registry is read over RPC, so this may take a few tries.
keepAnnounced(async () => `host ${(await relay.announce(hostKey.publicKey(), hostUrl)).id}`)
