/**
 * Relay server, for this machine only (it listens on 127.0.0.1).
 *
 * Takes the settings listed in run.ts, and:
 *
 *   MARKET_STATE_DIR      default .market/relay
 *   MARKET_PRIVATE_HOSTS  whether hosts may be at addresses that are not public, such as
 *                        127.0.0.1 (default true). Turn this off for a relay whose hosts
 *                        are run by others.
 */
import { fileURLToPath } from 'node:url'
import { envFlag } from '../../../packages/core/src/index.ts'
import { startRelay } from './run.ts'

await startRelay({
  address: '127.0.0.1',
  cors: false,
  allowPrivateHosts: envFlag('MARKET_PRIVATE_HOSTS', true),
  defaults: { stateDir: fileURLToPath(new URL('../../../.market/relay', import.meta.url)), maxActiveJobs: 100, maxJobSeconds: 3600 },
})
