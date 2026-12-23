import type { Server } from 'node:http'
import { join } from 'node:path'
import { Keypair } from '@stellar/stellar-sdk'
import { Beacon, envInt, envOr, KeyCaller, MarketContract, requireEnv, rpcServer, sealKeyFrom, TESTNET, type SealKey } from '@market/core'
import { Prover } from '@market/prover'
import { Desk } from './desk.ts'
import { operatorHttp } from './http.ts'
import { Journal } from './journal.ts'
import { Keeper } from './keeper.ts'
import { sponsorOf } from './sponsor.ts'
import { Till } from './till.ts'
import { errText } from './util.ts'

/**
 * What the operator's two entry points (main.ts and serve.ts) share. Both read:
 *
 *   MARKET_OPERATOR_SECRET  the operator's account (S...). It awards jobs, and opens what is sealed for it.
 *   MARKET_CONTRACT         the market contract (C...)
 *   MARKET_BEACON           another beacon than drand's, as JSON (for a network on this machine)
 *   MARKET_RPC_URL          Soroban RPC (default: the public testnet one)
 *   PORT                    default 8787
 *   MARKET_STATE_DIR        folder for a note of x402 payments that are on their way, so that a crash cannot
 *                           strand one; "none" keeps it in memory. Nothing else needs a place to be kept.
 *   MARKET_CLIENT_IP_HEADER      behind a proxy, the header in which the proxy puts the client's address
 *   MARKET_REQUESTS_PER_SECOND   requests a second one client may send (default 20)
 *   MARKET_CALLS_PER_MINUTE      calls a minute whose fee is paid for one client (default 30)
 */
export async function startOperator(opts: {
  /** Where to listen: 127.0.0.1 for this machine only, 0.0.0.0 for everyone. */
  address: string
  cors: boolean
  defaults: { stateDir: string; clientIpHeader?: string }
  /** Added to what `GET /info` says. */
  info?: Record<string, unknown>
  /** Runs when the operator is told to stop. */
  onStop?: () => void
}): Promise<void> {
  const key = Keypair.fromSecret(requireEnv('MARKET_OPERATOR_SECRET'))
  const market = new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT'))
  const sealKey = sealKeyFrom(key.rawSecretKey())
  const beacon = new Beacon()
  await checkMarket(market, key, sealKey, beacon)

  const operator = new KeyCaller(key)
  const sponsor = new KeyCaller(sponsorOf(key))
  const stateDir = envOr('MARKET_STATE_DIR', opts.defaults.stateDir)
  const journal = new Journal(stateDir === 'none' ? undefined : join(stateDir, `${key.publicKey()}.json`))
  const till = new Till({ market, operator, sponsor, journal })
  const keeper = new Keeper({ market, caller: operator, sealKey, beacon, prover: new Prover() })
  const http = operatorHttp({
    desk: new Desk({ market, operator, sponsor, till }),
    info: () => ({ market: market.id, network: TESTNET.id, operator: operator.address, sponsor: sponsor.address, x402: true, jobs: keeper.active, ...opts.info }),
    cors: opts.cors,
    clientIpHeader: envOr('MARKET_CLIENT_IP_HEADER', opts.defaults.clientIpHeader ?? '') || undefined,
    requestsPerSecond: envInt('MARKET_REQUESTS_PER_SECOND', 20, { min: 1 }),
    callsPerMinute: envInt('MARKET_CALLS_PER_MINUTE', 30, { min: 1 }),
  })

  await till.recover().catch((e) => console.error(`could not look after earlier payments: ${errText(e)}`))
  stopOnSignal(keeper, http, opts.onStop)
  keeper.start()
  till.start()
  const port = envInt('PORT', 8787, { min: 1, max: 65_535 })
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, opts.address, resolve)
  })
  console.log(`operator ${operator.address} on ${opts.address}:${port}, paying fees from ${sponsor.address}`)
}

/** Stop right away if the contract is not set up for this operator: no job would ever be awarded. */
async function checkMarket(market: MarketContract, key: Keypair, sealKey: SealKey, { info }: Beacon): Promise<void> {
  let config
  try {
    config = await market.config()
  } catch (e) {
    console.error(`could not read the market contract, going on without checking it: ${errText(e)}`)
    return
  }
  if (config.operator !== key.publicKey()) throw new Error(`market ${market.id} is set up for operator ${config.operator}, not for ${key.publicKey()}`)
  if (!Buffer.from(sealKey.publicKey).equals(Buffer.from(config.sealKey))) throw new Error(`market ${market.id} has everyone seal for another key`)
  if (config.beaconGenesis !== info.genesis || config.beaconPeriod !== info.period) throw new Error(`market ${market.id} goes by another beacon`)
}

/** On SIGTERM (a deploy, a service manager) or Ctrl-C: finish the steps being taken, then end the process. */
function stopOnSignal(keeper: Keeper, server: Server, onStop?: () => void): void {
  let since: number | undefined
  const stop = async (signal: string) => {
    if (since !== undefined) {
      // One Ctrl-C can arrive twice (from the terminal and passed on by npm), so only a later one means "right now".
      if (Date.now() - since > 1500) process.exit(1)
      return
    }
    since = Date.now()
    console.log(`${signal}: finishing what is under way`)
    onStop?.()
    server.closeIdleConnections()
    const answered = new Promise((r) => server.close(r))
    const enough = new Promise((r) => setTimeout(r, 25_000))
    await Promise.race([Promise.all([keeper.stop(), answered]), enough])
    process.exit(0)
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void stop(signal))
}
