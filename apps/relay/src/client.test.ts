import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Account, Keypair, nativeToScVal, rpc, SorobanDataBuilder, xdr, type Transaction } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { verifyCommitment, TESTNET } from '../../../packages/core/src/index.ts'
import { MarketClient, type MarketClientOptions, type MarketReader } from '../../../packages/sdk/src/index.ts'
import { relayHttp } from './http.ts'
import { fakeRelay, fakeRpc, honestHost, listen, makeRelay, newChannel, PRICE, RELAY, scriptedMarket, sleep, SPEC, startJob, steadyHost, voucher, type HostScript } from './testkit.ts'

/** Review 4: what the SDK does when the relay, the network or a job lets it down. */

const DONE = { n: 1000, primes: 168 }
const client = (url: string, c: { id: string; key: Keypair; market?: MarketReader }, over: Partial<MarketClientOptions> = {}) =>
  new MarketClient({ relayUrl: url, channel: c.id, key: c.key, market: c.market ?? scriptedMarket(), maxPricePerSec: PRICE, relayKey: RELAY, pollMs: 2, payAheadMs: 60_000, ...over })

/** A real relay behind something that can get in the way: `meddle` may answer or drop a request itself (and then returns true). */
async function relayBehind(script: { current: HostScript }, meddle: (req: IncomingMessage, res: ServerResponse, body: string) => boolean | 'drop answer') {
  const made = await makeRelay(script)
  const inner = await listen(relayHttp(made.relay))
  const bodies: string[] = []
  const url = await listen(
    createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      bodies.push(`${req.method} ${req.url} ${body}`)
      const verdict = meddle(req, res, body)
      if (verdict === true) return
      const answer = await fetch(`${inner}${req.url}`, { method: req.method, headers: { 'market-auth': String(req.headers['market-auth'] ?? '') }, body: req.method === 'GET' ? undefined : body })
      const text = await answer.text()
      if (verdict === 'drop answer') return void req.socket.destroy()
      res.writeHead(answer.status, { 'content-type': 'application/json' }).end(text)
    }),
  )
  return { ...made, url, bodies }
}

describe('finding 10: a passing network problem does not end a session', () => {
  it('sends the same voucher again when the answer to a payment is lost, and pays once', async () => {
    let drops = 2
    const { url, open, bodies } = await relayBehind({ current: honestHost(new Map(), { output: DONE }) }, (req) => (req.url!.endsWith('/pay') && drops-- > 0 ? 'drop answer' : false))
    const c = open()
    const agent = client(url, c)
    const r = await agent.rentCompute(SPEC, { maxSpend: '0.05' })
    expect(r).toMatchObject({ state: 'done', output: DONE, seconds: 1, spent: PRICE.toString() })
    const vouchers = bodies.filter((b) => b.includes('/pay')).map((b) => JSON.parse(b.slice(b.indexOf('{'))) as { amount: string; sig: string })
    expect(vouchers).toHaveLength(3)
    expect(new Set(vouchers.map((v) => `${v.amount} ${v.sig}`)).size).toBe(1)
    expect(agent.spent).toBe(PRICE)
  })

  it('waits for a relay that is starting up behind its proxy', async () => {
    let starting = 3
    const { url, open } = await relayBehind({ current: honestHost(new Map(), { output: DONE }) }, (_req, res) => {
      if (starting-- <= 0) return false
      res.writeHead(503, { 'content-type': 'text/html' }).end('<html>Service starting</html>')
      return true
    })
    await expect(client(url, open()).rentCompute(SPEC, { maxSpend: '0.01' })).resolves.toMatchObject({ state: 'done' })
  })

  it('signs again when a request was repeated on the way, but only once', async () => {
    let refusals = 1
    const refuse = (_req: IncomingMessage, res: ServerResponse) => {
      if (_req.url === '/info' || refusals-- <= 0) return false
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"this signed request was used before"}')
      return true
    }
    const { url, open, bodies } = await relayBehind({ current: honestHost(new Map(), { output: DONE }) }, refuse)
    await expect(client(url, open()).rentCompute(SPEC, { maxSpend: '0.01' })).resolves.toMatchObject({ state: 'done' })
    refusals = Infinity
    bodies.length = 0
    await expect(client(url, open()).rentCompute(SPEC, { maxSpend: '0.01' })).rejects.toThrow(/401/)
    expect(bodies.filter((b) => !b.includes('/info'))).toHaveLength(2)
  })

  it('says so at once when the address is not a relay', async () => {
    const page = await listen(createServer((_req, res) => res.end('<html>Hello</html>')))
    await expect(client(page, { id: newChannel(), key: Keypair.random() }).sync()).rejects.toThrow(/does not answer like a market relay/)
  })

  it('explains it when the relay lost the job, and goes on with the next one', async () => {
    const script = { current: steadyHost().script }
    const { relay, url, open } = await relayBehind(script, () => false)
    const agent = client(url, open())
    const lost = agent.rentCompute({ kind: 'hash', input: 'x', rounds: 5 }, { maxSpend: '0.02' })
    const outcome = expect(lost).rejects.toThrow('the relay restarted and no longer has this job; it was not charged')
    await sleep(150)
    // What a restart without a state folder leaves: nothing.
    const { channels, jobs } = relay as unknown as { channels: Map<string, unknown>; jobs: Map<string, unknown> }
    channels.clear()
    jobs.clear()
    await outcome
    expect(agent.spent).toBe(0n)
    script.current = honestHost(new Map(), { output: DONE })
    await expect(agent.rentCompute(SPEC, { maxSpend: '0.01' })).resolves.toMatchObject({ state: 'done' })
    expect(agent.spent).toBe(PRICE)
  })

  it('two sessions on one channel stay in step', async () => {
    const { url, open } = await relayBehind({ current: honestHost(new Map(), { output: DONE }) }, () => false)
    const c = open()
    const [a, b] = [client(url, c), client(url, c)]
    for (const session of [a, b, a, a, b]) await expect(session.rentCompute(SPEC, { maxSpend: '0.01' })).resolves.toMatchObject({ state: 'done' })
    expect(b.receipts).toHaveLength(5)
    await a.sync()
    expect(a.receipts).toEqual(b.receipts)
    expect(a.spent).toBe(5n * PRICE)
  })

  it('runs jobs asked for at the same time one after the other', async () => {
    const { url, open } = await relayBehind({ current: honestHost(new Map(), { output: DONE }) }, () => false)
    const agent = client(url, open())
    const all = await Promise.all([1, 2, 3].map(() => agent.rentCompute(SPEC, { maxSpend: '0.01' })))
    expect(all.map((r) => r.receipt.receipt.cumulative)).toEqual([1n, 2n, 3n].map((n) => (n * PRICE).toString()))
  })

  it('keeps the receipt for the seconds it paid when the channel starts closing during a job', async () => {
    const jobs = steadyHost()
    const { url, open, relay } = await relayBehind({ current: jobs.script }, () => false)
    const c = open()
    const run = client(url, c, { payAheadMs: 700 }).rentCompute(SPEC, { maxSpend: '0.05' })
    await sleep(100)
    ;(relay as unknown as { channels: Map<string, { closing: boolean }> }).channels.get(c.id)!.closing = true
    setTimeout(() => [...jobs.jobs.values()].forEach((j) => (j.state = 'stopped')), 700)
    await expect(run).resolves.toMatchObject({ state: 'stopped', seconds: 1, spent: PRICE.toString() })
  })
})

describe('finding 5: a failed job costs the agent nothing', () => {
  const failing: HostScript = (method, path, body) =>
    method === 'POST' && path === '/jobs' ? { json: { state: 'running', paidSeconds: 1 } } : method === 'POST' ? { json: { state: 'running', paidSeconds: body!.paidSeconds } } : { json: { state: 'failed', error: 'crashed' } }

  it('returns the failure with nothing spent, and signs the same amounts again for the next job', async () => {
    const script = { current: failing }
    const { url, open, bodies } = await relayBehind(script, () => false)
    const agent = client(url, open(), { payAheadMs: 10 })
    const failed = await agent.rentCompute(SPEC, { maxSpend: '0.03' })
    expect(failed).toMatchObject({ state: 'failed', stopReason: 'crashed', spent: '0', seconds: 0 })
    expect(failed.receipt.receipt).toMatchObject({ outcome: 'failed', amount: '0' })
    expect(agent.spent).toBe(0n)
    expect(agent.receipts).toEqual([])
    script.current = honestHost(new Map(), { output: DONE })
    await agent.rentCompute(SPEC, { maxSpend: '0.01' })
    expect(bodies.filter((b) => b.includes('/pay')).map((b) => JSON.parse(b.slice(b.indexOf('{'))).amount)).toEqual([PRICE.toString(), PRICE.toString()])
    expect(agent.receipts).toHaveLength(1)
    await expect(agent.close()).resolves.toMatchObject({ count: 1, total: PRICE.toString() })
  })

  it('says why a job did not even start', async () => {
    const { url, open } = await relayBehind({ current: () => ({ status: 400, json: { error: 'this host does not run generate jobs' } }) }, () => false)
    const agent = client(url, open())
    await expect(agent.rentCompute(SPEC, { maxSpend: '0.01' })).rejects.toThrow(/did not run, and was not charged.*does not run generate jobs/)
    expect(agent.spent).toBe(0n)
  })
})

describe('the SDK only counts what it signed', () => {
  const base = { jobId: 'job-1', auction: 0, hostId: 0, pricePerSec: PRICE.toString(), paidSeconds: 1, payDueInMs: 0 }

  it('does not take a relay\'s word for seconds it never paid', async () => {
    const amounts: bigint[] = []
    const chain = scriptedMarket()
    let polls = 0
    const url = await fakeRelay((method, path, body) => {
      if (path === '/jobs') return { ...base, state: 'pending', paidSeconds: 0, cumulative: '0' }
      if (method === 'POST') {
        amounts.push(BigInt(String(body.amount)))
        return { ...base, state: 'running', cumulative: '0' } // claims not to have taken it
      }
      return { ...base, state: polls++ > 3 ? 'stopped' : 'running', cumulative: (3n * PRICE).toString() } // and then claims three seconds
    }, { chain })
    const agent = client(url, { id: newChannel(), key: Keypair.random(), market: chain })
    await expect(agent.rentCompute(SPEC, { maxSpend: '0.05' })).rejects.toThrow(/without a receipt/)
    expect(new Set(amounts)).toEqual(new Set([PRICE]))
    expect(agent.spent).toBe(0n)
  })

  it('hands receipts back with a voucher for what they add up to, and no more', async () => {
    const { url, open, relay } = await relayBehind({ current: honestHost(new Map(), { output: DONE }) }, () => false)
    const c = open()
    const agent = client(url, c)
    for (let i = 0; i < 2; i++) await agent.rentCompute(SPEC, { maxSpend: '0.01' })
    const { channels } = relay as unknown as { channels: Map<string, unknown> }
    channels.clear()
    await agent.sync()
    expect(relay.channelView(c.id)).toMatchObject({ cumulative: 2n * PRICE })
    expect(agent.receipts).toHaveLength(2)

    // A relay that answers the hand-back with a higher total does not get it.
    const seen: Record<string, unknown>[] = []
    const greedy = await fakeRelay((_method, path, body) => {
      if (path.endsWith('/receipts')) return []
      if (!path.endsWith('/restore')) return { cumulative: '0', sig: null }
      seen.push(body)
      return { cumulative: (9n * PRICE).toString(), sig: null }
    }, { summary: false })
    ;(agent as unknown as { relayUrl: string }).relayUrl = greedy
    await expect(agent.sync()).rejects.toThrow(/more than this client has signed/)
    expect(seen[0]).toMatchObject({ have: 0, amount: (2n * PRICE).toString() })
    expect(verifyCommitment(c.key.publicKey(), c.id, 2n * PRICE, Buffer.from(String(seen[0].sig), 'base64'), TESTNET.passphrase)).toBe(true)
    expect(agent.spent).toBe(2n * PRICE)
  })
})

describe('finding 4: getting the deposit back', () => {
  it('closes a channel that was never used', async () => {
    const { url, open, calls } = await relayBehind({ current: honestHost(new Map()) }, () => false)
    const agent = client(url, open())
    await expect(agent.close()).resolves.toMatchObject({ closeTx: 'tx', count: 0 })
    await expect(agent.close()).resolves.toMatchObject({ closeTx: 'tx', count: 0 })
    expect(calls).toEqual(['close 0'])
  })

  /** A chain with one channel on it, which its payer can close and empty. */
  function chainWith(channel: string, key: Keypair) {
    const state = { ledger: 1000, effectiveAt: undefined as number | undefined, balance: 5n * PRICE, sent: [] as string[] }
    const reader = fakeRpc(channel, key, 0n) as unknown as { getLedgerEntries: () => Promise<{ entries: { val: xdr.LedgerEntryData }[] }> }
    const called = (tx: Transaction) => {
      const op = tx.operations[0]
      if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') throw new Error('unexpected operation')
      return op.func.invokeContract.functionName.toString()
    }
    const server = {
      async getLedgerEntries() {
        const { entries } = await reader.getLedgerEntries()
        const { val } = entries[0]
        if (state.effectiveAt !== undefined && val.type === 'contractData' && val.contractData.val.type === 'scvContractInstance') {
          val.contractData.val.instance.storage!.push(
            new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('CloseEffectiveAtLedger')]), val: nativeToScVal(state.effectiveAt, { type: 'u32' }) }),
          )
        }
        return { entries: [{ val, liveUntilLedgerSeq: 9_000 }], latestLedger: state.ledger }
      },
      getAccount: async () => new Account(key.publicKey(), '1'),
      simulateTransaction: async (tx: Transaction) => ({
        id: '1',
        latestLedger: state.ledger,
        events: [],
        _parsed: true,
        minResourceFee: '100',
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: called(tx) === 'balance' ? nativeToScVal(state.balance, { type: 'i128' }) : xdr.ScVal.scvVoid() },
      }),
      async sendTransaction(tx: Transaction) {
        const fn = called(tx)
        state.sent.push(fn)
        if (fn === 'close_start') state.effectiveAt = state.ledger + 120
        if (fn === 'refund') state.balance = 0n
        return { status: 'PENDING' }
      },
      getTransaction: async () => ({ status: 'SUCCESS', ledger: state.ledger, oldestLedgerCloseTime: '1', latestLedgerCloseTime: '2' }),
    }
    return { state, server: server as unknown as rpc.Server }
  }

  it('takes it back without the relay, in two steps, and does nothing twice', async () => {
    const c = { id: newChannel(), key: Keypair.random() }
    const { state, server } = chainWith(c.id, c.key)
    const agent = client('http://127.0.0.1:1', c, { server }) // no relay there
    const first = await agent.reclaim()
    expect(first).toMatchObject({ state: 'waiting', waitSeconds: 600, tx: expect.any(String) })
    state.ledger += 60
    expect(await agent.reclaim()).toEqual({ state: 'waiting', tx: undefined, waitSeconds: 300 })
    state.ledger += 60
    expect(await agent.reclaim()).toMatchObject({ state: 'refunded', tx: expect.any(String) })
    expect(await agent.reclaim()).toEqual({ state: 'refunded', tx: undefined })
    expect(state.sent).toEqual(['close_start', 'refund'])
  }, 15_000)

  it('only for the account that opened the channel', async () => {
    const c = { id: newChannel(), key: Keypair.random() }
    const { server, state } = chainWith(c.id, c.key)
    await expect(client('http://127.0.0.1:1', { ...c, key: Keypair.random() }, { server }).reclaim()).rejects.toThrow(/only the account that opened/)
    expect(state.sent).toEqual([])
  })
})

describe('what the relay reports about a job', () => {
  it('includes how many receipts it holds, so a client notices when some are gone', async () => {
    const { relay, open } = await makeRelay({ current: honestHost(new Map(), { output: DONE }) })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    expect(job.receipts).toBe(0)
    expect((await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))).receipts).toBe(1)
  })
})
