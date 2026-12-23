/**
 * The judge.
 *
 *   npm run judge                         decide by itself what can be checked by doing the work again
 *   npm run judge -- list                 the disputes that are open
 *   npm run judge -- show <job>           what was asked, what was delivered, and why the client rejected it
 *   npm run judge -- rule <job> <side>    decide for the `host` or for the `client`, which is final
 *
 *   MARKET_JUDGE_SECRET            the judge's account (S...), as set in the market
 *   MARKET_JUDGE_SEAL_SECRET       another secret (S...), only for opening what is sealed for the judge
 *   MARKET_JUDGE_OLD_SEAL_SECRETS  earlier ones, with commas in between, for disputes from before a change
 *   MARKET_CONTRACT                the market contract (C...)
 */
import { Keypair } from '@stellar/stellar-sdk'
import { envOr, MarketContract, requireEnv, rpcServer, stroopsToXlm, type Job } from '@market/core'
import { judgeSealKey } from './keys.ts'
import { Judge } from './judge.ts'

const key = Keypair.fromSecret(requireEnv('MARKET_JUDGE_SECRET'))
const market = new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT'))
const secrets = [requireEnv('MARKET_JUDGE_SEAL_SECRET'), ...envOr('MARKET_JUDGE_OLD_SEAL_SECRETS', '').split(',')].map((s) => s.trim()).filter(Boolean)
const judge = new Judge({ key, market, sealKeys: secrets.map((s) => judgeSealKey(Keypair.fromSecret(s))) })

const [command = 'run', id, side] = process.argv.slice(2)
const until = (job: Job) => `until ${new Date(job.dueAt! * 1000).toISOString()}`

/** What strangers wrote, on one line each and without anything a terminal would act on. */
const quoted = (text: unknown) => JSON.stringify(text).replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '?')

async function disputed(): Promise<Job> {
  if (!/^\d+$/.test(id ?? '')) throw new Error('say which job, by its number')
  const job = await market.job(Number(id))
  if (job.state !== 'disputed') throw new Error(`job ${id} is not in dispute, it is ${job.state}`)
  return job
}

async function run(): Promise<void> {
  switch (command) {
    case 'run': {
      const { judge: account, judgeKey } = await market.config()
      if (account !== key.publicKey()) throw new Error(`the judge of market ${market.id} is ${account}, not ${key.publicKey()}`)
      if (!Buffer.from(judgeSealKey(Keypair.fromSecret(secrets[0])).publicKey).equals(Buffer.from(judgeKey))) throw new Error(`market ${market.id} has everyone seal for another judge's key`)
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        process.once(signal, () => {
          judge.stop()
          process.exit(0)
        })
      }
      judge.start()
      return console.log(`judge ${key.publicKey()}`)
    }
    case 'list': {
      const open = await judge.disputes()
      for (const j of open) console.log(`job ${j.id}: ${j.terms.kind}, ${stroopsToXlm(j.escrow)} XLM, ${until(j)}`)
      return console.log(open.length === 0 ? 'No dispute is open.' : '')
    }
    case 'show': {
      const job = await disputed()
      const found = await judge.open(job)
      if ('payHost' in found) return console.log(`The ${found.payHost ? 'host' : 'client'} is right, as ${found.why}.`)
      return console.log(`Job ${job.id}, ${stroopsToXlm(job.escrow)} XLM, to be decided ${until(job)}\nasked for   ${quoted(found.full.work)}\ndelivered   ${quoted(found.output)}\ncomplaint   ${quoted(found.reason)}`)
    }
    case 'rule':
      if (side !== 'host' && side !== 'client') throw new Error('say who is right: host or client')
      return judge.rule(await disputed(), { payHost: side === 'host', why: 'a person decided' })
    default:
      throw new Error(`there is no "${command}": use list, show or rule`)
  }
}

run().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
