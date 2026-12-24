/**
 * The whole market end to end, on the network that `npm run testnet:setup` set
 * up. An operator, five demo hosts and the stand-in judge run as they would on
 * servers, each with its own keys, and nine clients put out a job, each to show
 * something else:
 *
 *   1. direct    A client posts from its own account. Hosts bid, the best wins, the client approves.
 *   2. x402      An agent whose account was paid from the private pool posts with one paid HTTP
 *                request. It holds no money for fees and never sends a transaction.
 *   3. missed    The winner bid over x402 and never delivers. It loses its deposit, and the runner-up
 *                does the job.
 *   4. wrong     The winner hands in a wrong result. The client rejects it, the judge does the work
 *                again, and the client has its money and the winner's deposit is gone.
 *   5. broken    One host sends noise for a bid, and is left out with evidence that anyone can check. The
 *                client complains with noise too: it loses the case, and the judge carries on.
 *   6. silent    The client never looks. The host is paid once the time for that is up. The operator
 *                has no room for its call, so it sends the call that it had signed for it itself.
 *   7. agents    Two agents that only have the MCP tools: one puts out a job in words and pays over
 *                x402, the other bids over x402, does it, and is paid when the first approves.
 *   8. back      The winner reads the job and hands it back, which costs half its deposit. It gives a
 *                reason that the judge accepts, and has that back.
 *   9. lying     The job is more work than its summary says. The operator calls it off, and no host
 *                has anything to do with it.
 *
 *   MARKET_E2E_FUND=plain   give the agent its money directly instead of through the pool
 *                           (which needs `npm run build:fund`)
 *   MARKET_HOST_MODEL=...   the first job is then a text for a small language model
 *                           (needs @huggingface/transformers)
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { Keypair, Operation } from '@stellar/stellar-sdk'
import { calls, contractLink, envOr, friendbot, isOver, KeyCaller, MarketContract, rpcServer, sealLetter, sendClassicOp, stroopsToXlm, xlmToStroops, type Job, type JobState, type MarketHost, type Work } from '@market/core'
import { HostClient, MarketClient, sponsoredBy, type Posting } from '@market/sdk'
import { bidOverX402, postOverX402 } from '@market/sdk/x402'
import { fundPrivately } from './lib/fund.ts'
import { sleep, startMarket, stopAll, until } from './lib/processes.ts'
import { key, load, logTx, settingsOf } from './lib/state.ts'

const PORT = 8789
const OPERATOR = `http://127.0.0.1:${PORT}`
const MODEL = envOr('MARKET_HOST_MODEL', '')
/** Seconds bidding stays open here. Real jobs can take up to a day. */
const WINDOW = Number(envOr('MARKET_E2E_WINDOW', '45'))

const s = load()
const settings = settingsOf(s)
const server = rpcServer()
const market = new MarketContract(server, settings.operator.MARKET_CONTRACT)
const OUT = new URL('../.market/e2e/', import.meta.url)
mkdirSync(OUT, { recursive: true })

function check(what: string, ok: boolean, seen?: unknown): void {
  if (!ok) throw new Error(`${what}${seen === undefined ? '' : `: ${JSON.stringify(seen, (_k, v) => (typeof v === 'bigint' ? String(v) : v))}`}`)
}

const report: Record<string, unknown> = {}
const { postFee, hostBond } = await market.config()

/** Follow a job, and say what happens to it. */
function follow(story: string, client: MarketClient, id: number, there: (job: Job) => boolean): Promise<Job> {
  return client.waitFor(id, there, {
    onChange: (job) => {
      const who = job.winner ? ` by host ${job.winner.hostId} for ${stroopsToXlm(job.winner.price)} XLM` : ''
      console.log(`  ${story.padEnd(7)} job ${id}: ${job.state}${job.state === 'open' ? `, ${job.bids.length} bids` : who}`)
    },
  })
}

/**
 * One posting after the other. Jobs are numbered in the order in which they
 * come, so of those that are sent at the same moment a ledger takes one, and the
 * rest try again. With nine of them and half a minute of bidding, the last ones
 * would come when their own time is nearly over.
 */
let postings: Promise<unknown> = Promise.resolve()
function inTurn<T>(post: () => Promise<T>): Promise<T> {
  const mine = postings.then(post)
  postings = mine.catch(() => undefined)
  return mine
}

const inState = (...states: JobState[]) => (job: Job) => states.includes(job.state)

async function balanceOf(account: string): Promise<bigint> {
  const entry = (await server.getAccountEntry(account)) as { balance: bigint }
  return BigInt(entry.balance)
}

async function newAccount(): Promise<Keypair> {
  const k = Keypair.random()
  await friendbot(k.publicKey())
  return k
}

const posting = (work: Work, over: Partial<Posting> = {}): Posting => ({ work, budget: xlmToStroops('4'), window: WINDOW, maxTime: 600, reviewTime: 3600, ...over })

/** The winner that the market's rules give for the offers that came to light, by the code that clients have. */
function checkWinner(job: Job): void {
  const { winner, budget } = job
  check('the job has a winner within the budget', winner !== undefined && budget !== undefined && winner.price <= budget && winner.time <= job.terms.maxTime, job)
}

async function direct(): Promise<void> {
  const client = new MarketClient({ market, key: key(s, 'client') })
  const work: Work = MODEL ? { kind: 'generate', prompt: 'The Moon is', maxTokens: 24 } : { kind: 'primes', n: 100_000_000 }
  const { id, hash, full } = await inTurn(() => client.post(posting(work)))
  logTx(s, `job ${id} is posted, with ${stroopsToXlm((await market.job(id)).terms.lock)} XLM locked`, hash!)

  // While bidding is on, nobody can tell the budget, and what a host sent is a box.
  const open = await follow('direct', client, id, (job) => job.bids.length >= 3)
  check('the budget is not there to be read while bidding is on', open.state === 'open' && open.budget === undefined && open.escrow === open.terms.lock - postFee, open)
  check('neither are the bids', open.bids.every((b) => !('price' in b)) && (await market.sealed(id, open.bids[0].hostId))?.length === 251)
  check('a job says what it is about, and not more', !JSON.stringify(open.terms.summary).includes(JSON.stringify(Object.values(full.work)[1])))

  const done = await follow('direct', client, id, inState('delivered'))
  checkWinner(done)
  check('the client got back what the job does not cost', done.escrow === done.winner!.price, done)
  const result = await client.result(done)
  if (!MODEL) check('the result is right', JSON.stringify(result?.output) === '{"n":100000000,"primes":5761455}', result)
  const before = await market.host(done.winner!.hostId)
  logTx(s, `job ${id} is approved with five stars`, (await client.approve(id, 5)).hash)
  const after = await market.host(done.winner!.hostId)
  check('the host was paid, and is rated higher', after.earned > before.earned && after.rating > before.rating && after.done === before.done + 1, { before, after })
  report.direct = { job: await market.job(id), output: result?.output }
}

/** An account that nothing on chain ties to the client. */
async function freshAccount(amount: bigint): Promise<Keypair> {
  const starter = key(s, 'sponsor') // no account that pays fees, but the operator's
  await friendbot(starter.publicKey())
  if (envOr('MARKET_E2E_FUND', 'pool') !== 'plain') return (await fundPrivately({ server, state: s, from: key(s, 'client'), starter, amount })).account
  const account = Keypair.random()
  await sendClassicOp(server, starter, Operation.createAccount({ destination: account.publicKey(), startingBalance: stroopsToXlm(amount + xlmToStroops('3')) }))
  return account
}

async function overX402(): Promise<void> {
  const agentKey = await freshAccount(xlmToStroops('10'))
  const agent = new MarketClient({ market, key: agentKey, caller: sponsoredBy(OPERATOR, agentKey) })
  const before = await balanceOf(agent.key.publicKey())
  const posted = await inTurn(() => postOverX402(agent, posting({ kind: 'hash', input: 'full moon', rounds: 3_000_000 }, { weights: { price: 20, rating: 20, time: 60 } }), { operator: OPERATOR }))
  check('the job was paid for over x402, in the same transaction', posted.payment?.transaction === posted.hash, posted.payment)
  logTx(s, `x402: ${stroopsToXlm(posted.payment!.amount)} XLM go straight into escrow, and job ${posted.id} is posted with them`, posted.hash!)
  const done = await follow('x402', agent, posted.id, inState('delivered'))
  checkWinner(done)
  const result = await agent.result(done)
  check('the agent can read the result', typeof (result?.output as { digest?: string }).digest === 'string', result)
  logTx(s, `job ${posted.id} is approved by the agent, and the operator pays the fee`, (await agent.approve(posted.id, 4)).hash)
  check('the agent paid the price of the job and of posting it, and not a stroop for fees', before - (await balanceOf(agent.key.publicKey())) === done.winner!.price + postFee)
  const { sequence } = (await server.getAccountEntry(agent.key.publicKey())) as unknown as { sequence?: unknown }
  report.x402 = { job: await market.job(posted.id), payment: posted.payment, agent: agent.key.publicKey(), sequence: String(sequence), output: result?.output }
}

/** A host that wins by promising more than it means to keep. */
async function badHost(name: string, viaX402: boolean): Promise<{ host: HostClient; id: number; bidFor: (job: Job) => Promise<void> }> {
  const k = await newAccount()
  const host = new HostClient({ market, key: k, caller: viaX402 ? sponsoredBy(OPERATOR, k) : undefined })
  const { id } = await host.register(name, 'Made up')
  return {
    host,
    id,
    bidFor: async (job) => {
      const offer = { price: 100n, time: 15 }
      if (!viaX402) return void (await host.bid(job, offer))
      const bid = await bidOverX402(host, job, offer, { operator: OPERATOR })
      check('the deposit was paid over x402, in the same transaction', bid.payment?.amount === job.deposit && bid.payment.transaction === bid.hash, bid)
      logTx(s, `x402: host ${id} pays its deposit of ${stroopsToXlm(job.deposit)} XLM, and its sealed bid for job ${job.id} goes in with it`, bid.hash)
    },
  }
}

async function missed(): Promise<void> {
  const [bad, k] = await Promise.all([badHost('Eclipse', true), newAccount()])
  const client = new MarketClient({ market, key: k })
  const { id } = await inTurn(() => client.post(posting({ kind: 'hash', input: 'half moon', rounds: 1_500_000 }, { window: WINDOW + 15 })))
  const job = await market.job(id)
  await bad.bidFor(job)
  const won = await follow('missed', client, id, inState('working'))
  check('the lowest and fastest offer won', won.winner?.hostId === bad.id, won.winner)
  check('others stand by, so the budget stays in escrow', won.escrow === won.budget && won.bids.some((b) => b.standby && b.hostId !== bad.id), won)
  const before = await balanceOf(k.publicKey())
  const done = await follow('missed', client, id, (j) => j.state === 'delivered' && j.winner?.hostId !== bad.id)
  const host = await market.host(bad.id)
  check('the host that let the job down lost its deposit and standing', host.locked === 0n && host.balance === 0n && host.missed === 1 && host.strikes === 1 && host.rating < 300 && host.bond === hostBond, host)
  const back = (await balanceOf(k.publicKey())) - before
  check('the client got back what the runner-up did not cost, and gains nothing from the miss', back === done.budget! - done.winner!.price, { back, done })
  await client.approve(id, 5)
  report.missed = { job: await market.job(id), slashed: host }
}

async function wrong(): Promise<void> {
  const [bad, k] = await Promise.all([badHost('Sputter', false), newAccount()])
  const client = new MarketClient({ market, key: k })
  const { id, full } = await inTurn(() => client.post(posting({ kind: 'primes', n: 20_000_000 }, { fallback: false })))
  const job = await market.job(id)
  await bad.bidFor(job)
  const won = await follow('wrong', client, id, inState('working'))
  check('the lowest and fastest offer won', won.winner?.hostId === bad.id, won.winner)
  check('the winner, and only the winner, was handed the job', (await bad.host.handover(won))?.salt === full.salt)
  await bad.host.deliver(won, { n: 20_000_000, primes: 7 })
  const delivered = await market.job(id)
  check('the client sees that it is wrong', JSON.stringify((await client.result(delivered))?.output).includes('"primes":7'))
  const before = await balanceOf(k.publicKey())
  const rejected = await client.reject(delivered, 'There are 1,270,607 primes up to 20,000,000.', full)
  logTx(s, `job ${id}: the client rejects a wrong result and puts up a deposit`, rejected.hash)
  const over = await follow('wrong', client, id, (j) => isOver(j.state))
  const host = await market.host(bad.id)
  check('the judge sided with the client', over.state === 'refunded' && host.missed === 1 && host.locked === 0n, { over, host })
  const fees = xlmToStroops('1')
  const back = (await balanceOf(k.publicKey())) - before
  check('the client has its money back, and no more than that', back > won.winner!.price - fees && back <= won.winner!.price, back)
  report.wrong = { job: over, host }
}

async function broken(): Promise<void> {
  const [k, ck] = await Promise.all([newAccount(), newAccount()])
  const host = new HostClient({ market, key: k })
  const { id: hostId } = await host.register('Static', 'Made up')
  const client = new MarketClient({ market, key: ck })
  const { id } = await inTurn(() => client.post(posting({ kind: 'primes', n: 10_000_000 })))
  const job = await market.job(id)
  const commitment = randomBytes(32)
  commitment[0] = 0 // or it is no number that the proof can take, and the contract refuses the bid
  await market.send(new KeyCaller(k), calls.bid(job, hostId, { commitment, box: randomBytes(251) }, true))
  const done = await follow('broken', client, id, inState('delivered'))
  check('a bid that cannot be opened is left out, and holds nobody up', done.bids.find((b) => b.hostId === hostId)?.unreadable === true && done.winner?.hostId !== hostId, done.bids)
  const leftOut = await client.leftOut(done)
  check('anyone can check that it does not open', leftOut.length === 1 && leftOut[0].hostId === hostId && leftOut[0].fair === true, leftOut)

  const nonsense = sealLetter(JSON.stringify({ reason: 7, job: { work: null } }), `complaint ${Buffer.from(market.tag(id)).toString('hex')}`, (await market.config(true)).judgeKey)
  await market.send(new KeyCaller(ck), calls.reject(done, nonsense))
  const over = await follow('broken', client, id, (j) => isOver(j.state))
  check('a complaint that makes no sense costs its client the case, and not the judge its life', over.state === 'paid', over)
  report.broken = { job: over, leftOut }
}

async function silent(): Promise<void> {
  const k = await newAccount()
  const noRoom = (async () => Response.json({ error: 'too many calls are waiting' }, { status: 503 })) as typeof fetch
  const client = new MarketClient({ market, key: k, caller: sponsoredBy(OPERATOR, k, noRoom) })
  const { id } = await inTurn(() => client.post(posting({ kind: 'primes', n: 30_000_000 }, { reviewTime: 10 })))
  const over = await follow('silent', client, id, (j) => isOver(j.state))
  check('the host was paid without a word from the client', over.state === 'paid' && over.escrow === 0n, over)
  report.silent = { job: over }
}

async function handedBack(): Promise<void> {
  const [bad, k] = await Promise.all([badHost('Wane', false), newAccount()])
  const client = new MarketClient({ market, key: k })
  const { id, full } = await inTurn(() => client.post(posting({ kind: 'primes', n: 15_000_000 }, { fallback: false, window: WINDOW + 5 })))
  const job = await market.job(id)
  await bad.bidFor(job)
  const won = await follow('back', client, id, inState('working'))
  check('the lowest and fastest offer won', won.winner?.hostId === bad.id, won.winner)
  // A browser that lost everything but its account could still show the judge what the job was.
  check('the client can read its own job back from the market', (await client.full(won))?.salt === full.salt)
  const before = await balanceOf(k.publicKey())
  const { hash, claimed } = await bad.host.handBack(id, 'My machine broke down.')
  logTx(s, `job ${id}: host ${bad.id} hands it back, loses half its deposit and asks the judge`, hash)
  const host = await market.host(bad.id)
  check('that costs half the deposit and counts against it', claimed && host.balance === job.deposit / 2n && host.locked === 0n && host.handedBack === 1 && host.strikes === 1 && host.rating < 300, host)
  const over = await market.job(id)
  check('the client has its whole budget back', over.state === 'missed' && (await balanceOf(k.publicKey())) - before === won.escrow, over)
  // A reason in words is for a person, so the judge's program leaves it alone. Here is that person.
  logTx(s, `job ${id}: the judge accepts the reason`, (await market.send(new KeyCaller(key(s, 'judge')), calls.answerClaim(id, bad.id, true))).hash)
  const cleared = await market.host(bad.id)
  check('the host has it all back, and its record is clean', cleared.balance === job.deposit && cleared.strikes === 0 && cleared.rating === 300, cleared)
  report.back = { job: await market.job(id), host: cleared }
}

async function lying(): Promise<void> {
  const k = await newAccount()
  const client = new MarketClient({ market, key: k })
  const { id } = await inTurn(() => client.post(posting({ kind: 'primes', n: 190_000_000 }, { summary: 'Count prime numbers, about 1 core-second of work.', window: WINDOW + 20 })))
  const over = await follow('lying', client, id, (j) => isOver(j.state))
  check('a job that is not what it says is called off, before a host has to deal with it', over.state === 'cancelled' && over.bids.length > 0 && over.winner === undefined && over.escrow === 0n, over)
  report.lying = { job: over }
}

interface JobAnswer {
  job: number
  state: JobState
  result?: string
  work?: Work
}

/** An agent with nothing but the MCP server. */
async function mcpAgent(name: string, k: Keypair, owner?: (question: string) => boolean) {
  const agent = new Client({ name, version: '1' }, { capabilities: owner ? { elicitation: {} } : {} })
  if (owner) agent.setRequestHandler(ElicitRequestSchema, async ({ params }) => ({ action: owner(params.message) ? 'accept' : 'decline' }))
  const env = { ...process.env, MARKET_CONTRACT: market.id, MARKET_AGENT_SECRET: k.secret(), MARKET_OPERATOR_URL: OPERATOR, MARKET_AGENT_DIR: fileURLToPath(new URL(`../.market/agents/${name}`, import.meta.url)), MARKET_ASK_OWNER: owner ? 'yes' : 'no' }
  await agent.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../packages/mcp/bin/market-mcp.mjs', import.meta.url))], env: env as Record<string, string> }))
  return {
    close: () => agent.close(),
    refused: async (tool: string, args: Record<string, unknown>) => (await agent.callTool({ name: tool, arguments: args })).isError === true,
    use: async (tool: string, args: Record<string, unknown>): Promise<JobAnswer> => {
      const res = await agent.callTool({ name: tool, arguments: args }, undefined, { timeout: 180_000 })
      const said = (res.content as { text: string }[])[0].text
      check(`the tool ${tool} works`, !res.isError, said)
      return JSON.parse(said) as JobAnswer
    },
  }
}

async function agents(): Promise<void> {
  const [ka, kb] = await Promise.all([newAccount(), newAccount()])
  // The owner of the first one wants to be asked, and says no once.
  const questions: string[] = []
  const [asker, doer] = await Promise.all([mcpAgent('asker', ka, (q) => questions.push(q) !== 1), mcpAgent('doer', kb)])
  try {
    await doer.use('join_as_host', { name: 'An agent', hardware: 'A language model' })
    const wanted = {
      work: { kind: 'custom', text: 'Name the three largest moons of Saturn, the largest first.' },
      summary: 'A short question about the solar system.',
      budget_xlm: '2',
      bidding_minutes: Math.max(WINDOW, 30) / 60,
      max_minutes: 10,
      review_minutes: 10,
    }
    check('an agent spends nothing when its owner says no', await asker.refused('post_job', wanted))
    const { job } = await inTurn(() => asker.use('post_job', wanted))
    console.log(`  agents  job ${job}: put out by an agent, in words, over x402`)
    await doer.use('bid', { job, price_xlm: '1.5', minutes: 5 })
    let seen = await doer.use('job_status', { job })
    while (seen.state === 'open') seen = await doer.use('job_status', { job, wait_seconds: 40 })
    check('the agent won', seen.state === 'working', seen)
    const { work } = await doer.use('read_won_job', { job })
    check('the winner can read the job', work?.kind === 'custom' && work.text.includes('Saturn'), work)
    await doer.use('deliver_result', { job, result: 'Titan, Rhea, Iapetus' })
    const delivered = await asker.use('job_status', { job })
    check('the first agent has the answer', delivered.result === 'Titan, Rhea, Iapetus', delivered)
    const paid = await asker.use('approve_result', { job, stars: 5 })
    check('and the second was paid', paid.state === 'paid', paid)
    check('the owner was asked before each step that costs money', questions.length === 3 && questions[2].startsWith(`Approve the result of job ${job}, which pays host`), questions)
    console.log(`  agents  job ${job}: done by another agent, and paid`)
    report.agents = { job: await market.job(job), result: delivered.result }
  } finally {
    await Promise.all([asker.close(), doer.close()])
  }
}

async function main(): Promise<void> {
  console.log(`Market ${market.id}`)
  startMarket(settings, PORT, { operator: { MARKET_CALLS_PER_MINUTE: '600' }, hosts: { MARKET_HOST_MODEL: MODEL, MARKET_HOST_MAX_JOBS: '8' } })
  await until('the operator', () => fetch(`${OPERATOR}/health`).then((r) => r.ok), 60)
  if (MODEL) await sleep(20_000) // so that every host has loaded it

  const heldBefore = await market.held()
  const before = s.txs.length
  // They do not get in each other's way: a market has many jobs at once.
  await Promise.all([direct(), overX402(), missed(), wrong(), broken(), silent(), agents(), handedBack(), lying()])

  const [hosts, held] = await Promise.all([market.hosts(), market.held()])
  const theirs = hosts.reduce((sum: bigint, h: MarketHost) => sum + h.balance + h.locked + h.bond, 0n)
  const jobs = await market.recent(20)
  const escrow = jobs.reduce((sum, j) => sum + j.escrow, 0n)
  check('every stroop in the market is accounted for', held.held === theirs + escrow + held.sunk, { held, theirs, escrow })
  check('and some of it is gone for good: fees, and what was slashed', held.sunk > heldBefore.sunk, held)
  const settled = jobs.every((j) => isOver(j.state)) && hosts.every((h) => h.locked === 0n)
  check('no job is open and no deposit locked', settled, { jobs: jobs.map((j) => j.state), locked: hosts.map((h) => h.locked) })

  console.log('\nWhat some of it cost in network fees')
  for (const { label, hash } of s.txs.slice(before)) {
    const tx = await server.getTransaction(hash)
    if (tx.status === 'SUCCESS') console.log(`  ${stroopsToXlm(BigInt(tx.resultXdr.feeCharged)).padEnd(10)} XLM  ${label}`)
  }

  const write = (name: string, data: unknown) => writeFileSync(new URL(`${name}.json`, OUT), JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v), 2) + '\n')
  write('summary', { at: new Date().toISOString(), market: market.id, marketLink: contractLink(market.id), stories: report, hosts, held, txs: s.txs })
  console.log('\nEnd-to-end run passed: posted, bid, awarded, delivered, approved, missed, slashed, handed back, disputed and settled.')
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(async () => {
    stopAll()
    await sleep(200)
    process.exit()
  })
