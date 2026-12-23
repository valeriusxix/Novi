/**
 * The judge.
 *
 *   npm run judge                         decide by itself what can be checked by doing the work again
 *   npm run judge -- list                 the disputes that are open, and the hosts that wait for an answer
 *   npm run judge -- show <job>           what was asked, what was delivered, and why the client rejected it;
 *                                         or why a host handed the job back
 *   npm run judge -- rule <job> <side>    decide for the `host` or for the `client`, which is final
 *   npm run judge -- answer <job> <host> <yes|no>
 *                                         whether a host that handed the job back was right to, and has back what it lost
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

const [command = 'run', id, side, word] = process.argv.slice(2)
const until = (job: Job) => `until ${new Date(job.dueAt! * 1000).toISOString()}`

/** What strangers wrote, on one line each and without anything a terminal would act on. */
const quoted = (text: unknown) => JSON.stringify(text).replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '?')

const number = (text: string | undefined, of: string) => {
  if (!/^\d+$/.test(text ?? '')) throw new Error(`say which ${of}, by its number`)
  return Number(text)
}

async function mine(): Promise<Job> {
  const job = await market.job(number(id, 'job'))
  if (job.judge !== key.publicKey()) throw new Error(`job ${id} has another judge: ${job.judge}`)
  return job
}

async function disputed(): Promise<Job> {
  const job = await mine()
  if (job.state !== 'disputed') throw new Error(`job ${id} is not in dispute, it is ${job.state}`)
  return job
}

async function run(): Promise<void> {
  switch (command) {
    case 'run': {
      const { judge: account, judgeKey } = await market.config()
      if (await market.dismissed(key.publicKey())) throw new Error(`the admin of market ${market.id} has dismissed this judge, so it can decide nothing any more`)
      // A job keeps the judge it was posted with, so one that was replaced still has some to look after.
      if (account !== key.publicKey()) console.error(`The judge of market ${market.id} is ${account} now. ${key.publicKey()} only decides about the jobs from before that`)
      else if (!Buffer.from(judgeSealKey(Keypair.fromSecret(secrets[0])).publicKey).equals(Buffer.from(judgeKey))) throw new Error(`market ${market.id} has everyone seal for another judge's key`)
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
      const { disputes, claims } = await judge.open()
      for (const j of disputes) console.log(`job ${j.id}: ${j.terms.kind}, ${stroopsToXlm(j.escrow)} XLM, ${until(j)}`)
      for (const c of claims) console.log(`job ${c.job.id}: ${c.job.terms.kind}, handed back by host ${c.hostId}, which waits for an answer`)
      return console.log(disputes.length + claims.length === 0 ? 'No dispute is open, and no host waits for an answer.' : '')
    }
    case 'show': {
      const job = await mine()
      for (const { hostId } of job.bids.filter((b) => b.claims)) {
        const found = await judge.readClaim({ job, hostId })
        if ('agree' in found) console.log(`Host ${hostId} handed job ${job.id} back, and is ${found.agree ? 'right' : 'wrong'}, as ${found.why}.`)
        else console.log(`Host ${hostId} handed job ${job.id} back\nposted as   ${quoted(job.terms.summary)}\nasked for   ${quoted(found.full.work)}\nit says     ${quoted(found.reason)}`)
      }
      if (job.state !== 'disputed') return job.bids.some((b) => b.claims) ? undefined : console.log(`There is nothing to decide about job ${id}: it is ${job.state}.`)
      const found = await judge.read(job)
      if ('payHost' in found) return console.log(`The ${found.payHost ? 'host' : 'client'} is right, as ${found.why}.`)
      return console.log(`Job ${job.id}, ${stroopsToXlm(job.escrow)} XLM, to be decided ${until(job)}\nasked for   ${quoted(found.full.work)}\ndelivered   ${quoted(found.output)}\ncomplaint   ${quoted(found.reason)}`)
    }
    case 'rule':
      if (side !== 'host' && side !== 'client') throw new Error('say who is right: host or client')
      return judge.rule(await disputed(), { payHost: side === 'host', why: 'a person decided' })
    case 'answer':
      if (word !== 'yes' && word !== 'no') throw new Error('say whether the host was right to hand the job back: yes or no')
      return judge.answer({ job: await mine(), hostId: number(side, 'host') }, { agree: word === 'yes', why: 'a person decided' })
    default:
      throw new Error(`there is no "${command}": use list, show, rule or answer`)
  }
}

run().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
