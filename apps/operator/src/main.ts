/**
 * The operator.
 *
 *   MARKET_OPERATOR_SECRET       its account (S...), as set in the market. It awards jobs.
 *   MARKET_OPERATOR_SEAL_SECRET  another secret (S...), only for opening what is sealed for the operator
 *   MARKET_SPONSOR_SECRET        a third one (S...), for the accounts that pay other people's fees (see sponsor.ts)
 *   MARKET_CONTRACT              the market contract (C...)
 *   MARKET_BEACON                another beacon than drand's, as JSON (for a network on this machine)
 *   MARKET_RPC_URL               Soroban RPC (default: the public testnet one)
 *   PORT                         default 8787
 *   MARKET_PUBLIC                yes to listen for everyone and not for this machine only (default on Railway)
 *   MARKET_SPONSORS              accounts that pay fees, so calls that can be sent at once (default 5)
 *   MARKET_FEES_PER_DAY          the most they spend in a day, in XLM (default 50), restarts or not
 *   MARKET_HORIZON_URL           where to see what they spent before a restart (default: the public testnet one)
 *   MARKET_CLIENT_IP_HEADER      behind a proxy, the header in which the proxy puts the client's address
 *                                (default on Railway: x-real-ip, which its proxy sets)
 *   MARKET_REQUESTS_PER_SECOND   requests a second one address may send (default 20)
 *   MARKET_CALLS_PER_MINUTE      calls a minute whose fee is paid for one address (default 30)
 *   MARKET_CALLS_PER_ACCOUNT     and for one account (default 12)
 *
 * The three secrets have nothing to do with each other, so that each can be
 * replaced by itself. It keeps nothing on disk: everything is in the contract,
 * or in the history of its accounts.
 */
import type { Server } from 'node:http'
import { Keypair } from '@stellar/stellar-sdk'
import { Beacon, envFlag, envInt, envOr, KeyCaller, MarketContract, requireEnv, rpcServer, sealKeyFrom, TESTNET, xlmToStroops, type SealKey } from '@market/core'
import { Prover } from '@market/prover'
import { Desk } from './desk.ts'
import { operatorHttp } from './http.ts'
import { Keeper } from './keeper.ts'
import { feesToday, runningOut } from './ledger.ts'
import { Sponsors, sponsorsOf } from './sponsor.ts'
import { Till } from './till.ts'
import { errText } from './util.ts'

const onRailway = envOr('RAILWAY_ENVIRONMENT_ID', '') !== ''
const secret = (name: string) => Keypair.fromSecret(requireEnv(name))

const key = secret('MARKET_OPERATOR_SECRET')
const sealKey = sealKeyFrom(secret('MARKET_OPERATOR_SEAL_SECRET').rawSecretKey(), 'operator')
const market = new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT'))
const beacon = new Beacon()
await checkMarket(market, key, sealKey, beacon)

const accounts = sponsorsOf(secret('MARKET_SPONSOR_SECRET'), envInt('MARKET_SPONSORS', 5, { min: 1, max: 50 }))
const sponsors = new Sponsors({ accounts, feesPerDay: Number(xlmToStroops(envOr('MARKET_FEES_PER_DAY', '50'))), spentBefore: () => feesToday(accounts.map((k) => k.publicKey())) })
const caller = new KeyCaller(key)
const keeper = new Keeper({ market, caller, sealKey, beacon, prover: new Prover() })
const http = operatorHttp({
  desk: new Desk({ market, operator: key.publicKey(), sponsors, till: new Till(market, accounts), callsPerAccount: envInt('MARKET_CALLS_PER_ACCOUNT', 12, { min: 1 }) }),
  info: () => ({ market: market.id, network: TESTNET.id, operator: key.publicKey(), x402: true, jobs: keeper.active }),
  cors: true,
  clientIpHeader: envOr('MARKET_CLIENT_IP_HEADER', onRailway ? 'x-real-ip' : '') || undefined,
  requestsPerSecond: envInt('MARKET_REQUESTS_PER_SECOND', 20, { min: 1 }),
  callsPerMinute: envInt('MARKET_CALLS_PER_MINUTE', 30, { min: 1 }),
})

stopOnSignal(keeper, http)
keeper.start()
// What is on chain is only kept for as long as somebody pays for it. The jobs see to themselves, and this to the contract.
const stay = () =>
  caller.keep(market.server, market.id).then(
    (tx) => tx && console.log(`the contract is kept on chain for another month (${tx.hash})`),
    (e) => console.error(`could not see to it that the contract is kept on chain: ${errText(e)}`),
  )
void stay()
setInterval(stay, 12 * 3_600_000).unref()
const learn = (): Promise<unknown> =>
  sponsors.learn().catch((e) => {
    console.error(`not known yet what was spent on fees today, so only urgent calls are paid for: ${errText(e)}`)
    setTimeout(learn, 30_000).unref()
  })
await learn()
const purses = [
  { name: 'the operator', address: key.publicKey(), least: xlmToStroops('50') },
  ...accounts.map((k, i) => ({ name: `account ${i + 1} that pays fees`, address: k.publicKey(), least: xlmToStroops('20') })),
]
const lookAtPurses = async () => {
  for (const warning of await runningOut(market.server, purses)) console.error(`WARNING: ${warning}`)
}
void lookAtPurses()
setInterval(lookAtPurses, 15 * 60_000).unref()
const port = envInt('PORT', 8787, { min: 1, max: 65_535 })
const address = envFlag('MARKET_PUBLIC', onRailway) ? '0.0.0.0' : '127.0.0.1'
await new Promise<void>((resolve, reject) => {
  http.once('error', reject)
  http.listen(port, address, resolve)
})
console.log(`operator ${key.publicKey()} on ${address}:${port}, with ${accounts.length} accounts that pay fees`)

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
function stopOnSignal(keeper: Keeper, server: Server): void {
  let since: number | undefined
  const stop = async (signal: string) => {
    if (since !== undefined) {
      // One Ctrl-C can arrive twice (from the terminal and passed on by npm), so only a later one means "right now".
      if (Date.now() - since > 1500) process.exit(1)
      return
    }
    since = Date.now()
    console.log(`${signal}: finishing what is under way`)
    server.closeIdleConnections()
    const answered = new Promise((r) => server.close(r))
    const enough = new Promise((r) => setTimeout(r, 25_000))
    await Promise.race([Promise.all([keeper.stop(), answered]), enough])
    process.exit(0)
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void stop(signal))
}
