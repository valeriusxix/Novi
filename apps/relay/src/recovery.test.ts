import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { auditReceipts, receiptsRoot, type JobSpec } from '../../../packages/core/src/index.ts'
import { MarketClient } from '../../../packages/sdk/src/index.ts'
import type { RelayChain } from './chain.ts'
import { relayHttp } from './http.ts'
import { FileStore, type RelayStore } from './store.ts'
import { fakeChain, makeRelay, PRICE, RELAY, sleep, steadyHost } from './testkit.ts'

/**
 * Review 4, findings 1 and 6: what a restart of the relay may cost.
 *
 * An agent runs two jobs and closes its channel through the real SDK over
 * HTTP, while the relay is stopped dead at one chosen moment and started
 * again. Every moment is tried: each request, each answer, each write to
 * disk, and just before and after each transaction.
 */

const dirs: string[] = []
const servers: Server[] = []
afterAll(() => {
  for (const s of servers) s.close()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const never = () => new Promise<never>(() => undefined)

/** Counts the relay's steps and stops it for ever at step `at`: from then on, nothing it does has an effect. */
function mortal(at: number) {
  let steps = 0
  let dead = false
  let onDeath = () => undefined as void
  const step = async () => {
    if (dead) return never()
    if (++steps === at) {
      dead = true
      onDeath()
      return never()
    }
  }
  return { step, steps: () => steps, dead: () => dead, onDeath: (fn: () => void) => (onDeath = fn) }
}
type Life = ReturnType<typeof mortal>

function mortalStore(store: RelayStore, { step }: Life): RelayStore {
  const both = async <T>(fn: () => Promise<T>) => {
    await step()
    return fn()
  }
  return {
    load: () => store.load(),
    saveChannel: (s) => both(() => store.saveChannel(s)),
    saveReceipts: (c, r, n) => both(() => store.saveReceipts(c, r, n)),
    forgetChannel: (c) => both(() => store.forgetChannel(c)),
    saveDue: (d) => both(() => store.saveDue(d)),
    forgetDue: (id) => both(() => store.forgetDue(id)),
  }
}

function mortalChain(chain: RelayChain, { step }: Life): RelayChain {
  /** Before the transaction is sent, and after it went through but before the relay hears of it. */
  const around = async <T>(send: () => Promise<T>) => {
    await step()
    const sent = await send()
    await step()
    return sent
  }
  return {
    ...chain,
    openAuction: (...a) => around(() => chain.openAuction(...a)),
    award: (...a) => around(() => chain.award(...a)),
    complete: (...a) => around(() => chain.complete(...a)),
    closeUnpaid: (...a) => around(() => chain.closeUnpaid(...a)),
    closeChannel: (...a) => around(() => chain.closeChannel(...a)),
    settleChannel: (...a) => around(() => chain.settleChannel(...a)),
    anchorReceipts: (...a) => around(() => chain.anchorReceipts(...a)),
  }
}

const listen = (s: Server) =>
  new Promise<string>((r) => {
    servers.push(s)
    s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`))
  })

const TWO_SECONDS: JobSpec = { kind: 'primes', n: 2000 }
const ONE_SECOND: JobSpec = { kind: 'primes', n: 1000 }

/** Run the whole session with the relay dying at step `at`, and report what is left of it. */
async function session(at: number, onDisk: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'market-relay-'))
  dirs.push(dir)
  const fc = fakeChain()
  const { id, key, market } = fc.open()
  const host = steadyHost((spec) => (spec === undefined ? 1 : (spec as { n: number }).n / 1000))
  const life = mortal(at)
  let restarts = 0
  let target = ''
  const waiting = new Set<ServerResponse>()

  const start = async (alive: Life) => {
    const store = onDisk ? mortalStore(new FileStore(dir), alive) : undefined
    const { relay } = await makeRelay({ current: host.script }, { chain: mortalChain(fc.chain, alive), store, channelCheckMs: 0 }, fc)
    await relay.tidyUp()
    target = await listen(relayHttp(relay))
    return { relay, alive }
  }
  let current = await start(life)

  // The address the agent uses. Whatever is running behind it answers, and if that dies, connections drop.
  const front = await listen(
    createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const { alive } = current
      waiting.add(res)
      await alive.step()
      const answer = await fetch(`${target}${req.url}`, {
        method: req.method,
        headers: { 'market-auth': String(req.headers['market-auth'] ?? '') },
        body: req.method === 'GET' ? undefined : Buffer.concat(chunks),
      })
      const text = await answer.text()
      await alive.step()
      waiting.delete(res)
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.end(text)
    }),
  )
  let restarted: Promise<void> = Promise.resolve()
  life.onDeath(() => {
    restarts++
    restarted = start(mortal(Infinity)).then((next) => {
      current = next
      for (const res of waiting) res.destroy()
      waiting.clear()
    })
  })

  const client = new MarketClient({ relayUrl: front, channel: id, key, market, maxPricePerSec: PRICE, relayKey: RELAY, pollMs: 2, payAheadMs: 60_000 })
  const errors: string[] = []
  const run = async (spec: JobSpec, seconds: bigint) => {
    try {
      const r = await client.rentCompute(spec, { maxSpend: seconds * PRICE })
      expect(r.output).toEqual(host.outputOf(spec))
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e))
    }
  }
  await run(TWO_SECONDS, 2n)
  await run(ONE_SECOND, 1n)
  const closed = await client.close()
  if (life.dead()) await restarted
  for (let i = 0; i < 4; i++) {
    await current.relay.sweep()
    await sleep(5)
  }
  return { client, closed, errors, restarts, calls: fc.calls, auctions: fc.auctions, steps: life.steps(), channel: id, relay: current.relay }
}

/** Try every moment, a few at a time. */
async function everyMoment(onDisk: boolean, check: (at: number, s: Awaited<ReturnType<typeof session>>) => void): Promise<number> {
  const whole = await session(Infinity, onDisk)
  check(0, whole)
  let next = 1
  const worker = async () => {
    for (let at = next++; at <= whole.steps; at = next++) {
      const s = await session(at, onDisk)
      expect(s.restarts, `the relay should have died at step ${at}`).toBe(1)
      check(at, s)
    }
  }
  await Promise.all(Array.from({ length: 12 }, worker))
  return whole.steps
}

describe('review 4, findings 1 and 6: a relay that stops dead at any moment', () => {
  it('with a state folder: loses no receipt, pays the host exactly once per job, and closes at the right amount', async () => {
    const steps = await everyMoment(true, (at, { client, closed, calls, auctions, channel, relay }) => {
      const where = `died at step ${at}: ${calls.join(', ')}`
      const receipts = client.receipts.map((r) => r.receipt)
      const amounts = receipts.map((r) => BigInt(r.amount))
      expect(amounts.reduce((a, b) => a + b, 0n), where).toBe(client.spent)
      // The host is paid once for every job the agent was charged for, whenever the relay went down.
      expect(calls.filter((c) => c.startsWith('pay ')).sort(), where).toEqual(amounts.map((a) => `pay ${a}`).sort())
      for (const r of receipts) expect(auctions[r.auction], where).toMatchObject({ state: 'paid', seconds: r.seconds, winner: r.hostId, price: BigInt(r.pricePerSec), job: r.jobHash })
      // Nothing that was won is left hanging. An auction the relay went down in the middle of stays open for good.
      expect(auctions.filter((a) => a.state === 'awarded' || a.state === 'accepted'), where).toEqual([])
      expect(relay.counts.payouts, where).toBe(0)
      // The chain gets a root that covers exactly those jobs.
      expect(closed, where).toMatchObject({ count: receipts.length, total: client.spent.toString(), root: receiptsRoot(receipts).toString('hex') })
      expect(auditReceipts(client.receipts, { relay: RELAY, channel, expectedRoot: closed.root }).problems, where).toEqual([])
      expect(new Set(calls.filter((c) => c.startsWith('close '))), where).toEqual(new Set([`close ${client.spent}`]))
    })
    expect(steps).toBeGreaterThan(30) // or the test does not look at much
  }, 60_000)

  it('without one: the agent hands its receipts back, so they are still anchored and it is never charged twice', async () => {
    await everyMoment(false, (at, { client, closed, calls, channel }) => {
      const where = `died at step ${at}: ${calls.join(', ')}`
      const receipts = client.receipts.map((r) => r.receipt)
      const total = receipts.reduce((a, r) => a + BigInt(r.amount), 0n)
      expect(total, where).toBe(client.spent)
      expect(closed, where).toMatchObject({ count: receipts.length, total: total.toString(), root: receiptsRoot(receipts).toString('hex') })
      expect(auditReceipts(client.receipts, { relay: RELAY, channel, expectedRoot: closed.root }).problems, where).toEqual([])
      expect(new Set(calls.filter((c) => c.startsWith('close '))), where).toEqual(new Set([`close ${client.spent}`]))
      // What the relay had not paid out yet is forgotten with it. It must not be paid twice.
      expect(calls.filter((c) => c.startsWith('pay ')).length, where).toBeLessThanOrEqual(2)
    })
  }, 60_000)
})
