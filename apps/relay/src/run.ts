import type { Server } from 'node:http'
import { join } from 'node:path'
import { Keypair } from '@stellar/stellar-sdk'
import {
  Beacon,
  CHANNEL_WASM,
  envFlag,
  envInt,
  envOr,
  MarketContract,
  requireEnv,
  rpcServer,
  sealKeyFrom,
  stroopsToXlm,
  TESTNET,
  XLM_SAC_TESTNET,
  type SealKey,
} from '../../../packages/core/src/index.ts'
import { Prover } from '../../../packages/prover/src/index.ts'
import { SorobanChain } from './chain.ts'
import type { PrivateHosts } from './hostFetch.ts'
import { relayHttp } from './http.ts'
import { Relay } from './relay.ts'
import { FileStore } from './store.ts'
import { errText } from './util.ts'

/**
 * What the relay's two entry points (main.ts and serve.ts) share. Both read:
 *
 *   MARKET_RELAY_SECRET     relay account key (S...): the payee of every channel
 *   MARKET_CONTRACT         market contract id (C...)
 *   MARKET_WINDOW_SECONDS   how long bidding stays open (default 20)
 *   MARKET_BEACON           another beacon than drand's, as JSON (for a network on this machine)
 *   MARKET_RPC_URL          Soroban RPC (default: the public testnet one)
 *   PORT                   default 8787
 *   MARKET_STATE_DIR        folder for vouchers, receipts and unpaid payouts, so a restart does not lose
 *                          them; "none" keeps them in memory only
 *   MARKET_MAX_JOB_SECONDS  most seconds one job may run
 *   MARKET_MAX_ACTIVE_JOBS  jobs running at once
 *   MARKET_SHUTDOWN_SECONDS how long to finish up when told to stop (default 25)
 *   MARKET_SETTLE_ON_EXIT   collect every voucher before stopping (default: only without a state folder)
 *   MARKET_CLIENT_IP_HEADER behind a proxy, the header in which the proxy puts the client's address;
 *                          without it, everyone behind the proxy shares one request limit
 *   MARKET_REQUESTS_PER_SECOND  requests a second one client may send (default 100)
 */
export async function startRelay(opts: {
  /** Where to listen: 127.0.0.1 for this machine only, 0.0.0.0 for everyone. */
  address: string
  cors: boolean
  allowPrivateHosts: PrivateHosts
  defaults: { stateDir: string; maxActiveJobs: number; maxJobSeconds: number; clientIpHeader?: string }
  /** Added to what GET /info says. */
  info?: Record<string, unknown>
  /** Runs once the relay has stopped, before the process ends. */
  onStop?: () => void
}): Promise<{ relay: Relay }> {
  const key = Keypair.fromSecret(requireEnv('MARKET_RELAY_SECRET'))
  const server = rpcServer()
  const market = new MarketContract(server, requireEnv('MARKET_CONTRACT'))
  const sealKey = sealKeyFrom(key.rawSecretKey())
  const beacon = new Beacon()
  await checkMarket(market, key, sealKey, beacon)
  const port = envInt('PORT', 8787, { min: 1, max: 65_535 })
  const stateDir = envOr('MARKET_STATE_DIR', opts.defaults.stateDir)
  // One folder per relay key, so that changing the key does not mix up two relays' channels.
  const store = stateDir === 'none' ? undefined : new FileStore(join(stateDir, key.publicKey()))
  const relay = new Relay({
    key,
    chain: new SorobanChain(server, key, market),
    auctions: { market: market.id, sealKey, beacon, prover: new Prover(), window: envInt('MARKET_WINDOW_SECONDS', 20, { min: 10, max: 3600 }) },
    token: XLM_SAC_TESTNET,
    passphrase: TESTNET.passphrase,
    channelWasmHash: CHANNEL_WASM,
    store,
    allowPrivateHosts: opts.allowPrivateHosts,
    maxJobSeconds: envInt('MARKET_MAX_JOB_SECONDS', opts.defaults.maxJobSeconds, { min: 1 }),
    maxActiveJobs: envInt('MARKET_MAX_ACTIVE_JOBS', opts.defaults.maxActiveJobs, { min: 1 }),
  })
  const http = relayHttp(relay, { market: market.id, network: TESTNET.id, ...opts.info }, {
    cors: opts.cors,
    clientIpHeader: envOr('MARKET_CLIENT_IP_HEADER', opts.defaults.clientIpHeader ?? '') || undefined,
    requestsPerSecond: envInt('MARKET_REQUESTS_PER_SECOND', 100, { min: 1 }),
  })
  const seconds = envInt('MARKET_SHUTDOWN_SECONDS', 25)
  const settle = envFlag('MARKET_SETTLE_ON_EXIT', store === undefined)

  if (store) console.log(`keeping state in ${stateDir}`)
  else
    console.warn(
      'WARNING: keeping state in memory only, so a crash loses the vouchers not yet collected and unpaid host payouts ' +
        '(idle channels are collected after 5 minutes, and all before stopping). On Railway, attach a volume to this service; elsewhere, set MARKET_STATE_DIR.',
    )
  await relay.load()
  relay.tidyUp().catch((e) => console.error(`could not look for unfinished auctions: ${errText(e)}`))
  stopOnSignal(relay, http, { settle, seconds, onStop: opts.onStop })
  // Settle any channel whose payer starts a close, and finish jobs whose host went away.
  relay.watch()
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, opts.address, resolve)
  })
  console.log(`market relay ${key.publicKey()} on ${opts.address}:${port}`)
  return { relay }
}

/** Stop right away if the contract is not set up for this relay: no auction would ever come to an end. */
async function checkMarket(market: MarketContract, key: Keypair, sealKey: SealKey, beacon: Beacon): Promise<void> {
  let config
  try {
    config = await market.config()
  } catch (e) {
    console.error(`could not read the market contract, going on without checking it: ${errText(e)}`)
    return
  }
  const { genesis, period } = beacon.info
  if (config.relay !== key.publicKey()) throw new Error(`market ${market.id} is set up for relay ${config.relay}, not for ${key.publicKey()}`)
  if (!sealKey.publicKey.every((b, i) => b === config.sealKey[i])) throw new Error(`market ${market.id} has hosts seal their prices for another key`)
  if (config.beaconGenesis !== genesis || config.beaconPeriod !== period) throw new Error(`market ${market.id} goes by another beacon`)
}

/** On SIGTERM (a deploy, a service manager) or Ctrl-C: finish up, then end the process. */
function stopOnSignal(relay: Relay, server: Server, opts: { settle: boolean; seconds: number; onStop?: () => void }): void {
  let since: number | undefined
  const stop = async (signal: string) => {
    if (since !== undefined) {
      // One Ctrl-C can arrive twice (from the terminal and passed on by npm), so only a later one means "right now".
      if (Date.now() - since > 1500) process.exit(1)
      return
    }
    since = Date.now()
    console.log(`${signal}: no new jobs; finishing what is running (at most ${opts.seconds} s)`)
    const left = await relay.shutdown({ settle: opts.settle, timeoutMs: opts.seconds * 1000 })
    if (left.jobs > 0) console.log(`  ${left.jobs} jobs did not end in time`)
    if (left.payouts > 0) console.log(`  ${left.payouts} payouts to hosts are still to be made`)
    if (left.uncollected > 0n) console.log(`  ${stroopsToXlm(left.uncollected)} XLM in vouchers is not collected yet`)
    server.close()
    opts.onStop?.()
    console.log('stopped')
    process.exit(0)
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      stop(signal).catch((e) => {
        console.error('could not stop cleanly:', e)
        process.exit(1)
      })
    })
  }
}
