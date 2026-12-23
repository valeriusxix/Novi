/**
 * Operator, demo hosts and stand-in judge in one process, for running the
 * public testnet demo on a single small server. They share nothing but the
 * process: each has an account of its own, and they only meet in the contract.
 *
 * Takes the settings listed in run.ts, and:
 *
 *   MARKET_HOSTS             the hosts as JSON: [{ "secret": "S...", "price": "0.04", "pace": 3 }, ...], each
 *                            of which has joined the market (prices as in apps/host/src/prices.ts)
 *   MARKET_JUDGE_SECRET      the judge's account (S...). Without it nobody judges here.
 *   MARKET_HOST_MODEL        optional model for text generation (needs @huggingface/transformers)
 *   MARKET_HOST_MAX_JOBS     jobs each host takes on at once (default 3)
 *   MARKET_STATE_DIR         default: the disk (volume) attached to the service on Railway, if there is one,
 *                            and otherwise "none", because files elsewhere are gone after a deploy
 *   MARKET_CLIENT_IP_HEADER  default on Railway: x-real-ip, which its proxy sets
 */
import { Keypair } from '@stellar/stellar-sdk'
import { envInt, envOr, MarketContract, requireEnv, rpcServer } from '@market/core'
import { startHost, type HostAgent } from '@market/host'
import { Judge } from '@market/judge'
import { startOperator } from './run.ts'

const market = new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT'))
const model = envOr('MARKET_HOST_MODEL', '') || undefined
const maxJobs = envInt('MARKET_HOST_MAX_JOBS', 3, { min: 1 })
const hosts: HostAgent[] = []
let judge: Judge | undefined

const named = (name: string) => (message: string) => console.log(`[${name}] ${message}`)

await startOperator({
  address: '0.0.0.0',
  cors: true,
  defaults: {
    stateDir: envOr('RAILWAY_VOLUME_MOUNT_PATH', 'none'),
    clientIpHeader: envOr('RAILWAY_ENVIRONMENT_ID', '') !== '' ? 'x-real-ip' : undefined,
  },
  info: { textGeneration: model !== undefined },
  onStop: () => {
    for (const h of hosts) h.stop()
    judge?.stop()
  },
})

const judgeSecret = envOr('MARKET_JUDGE_SECRET', '')
if (judgeSecret) {
  judge = new Judge({ market, key: Keypair.fromSecret(judgeSecret), log: named('judge') })
  judge.start()
}
// One after the other: the first one to need a model downloads it, and the rest find it there.
for (const { secret, price, pace } of JSON.parse(envOr('MARKET_HOSTS', '[]')) as { secret: string; price: string; pace?: number }[]) {
  const key = Keypair.fromSecret(secret)
  hosts.push(await startHost({ key, market, price, pace, model, maxJobs, log: named(`host ${key.publicKey().slice(0, 5)}`) }))
}
