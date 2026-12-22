import { Keypair } from '@stellar/stellar-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AUTH_HEADER, ReplayGuard, signRequest, TxRejectedError, TxUnknownError, type JobSpec } from '../../../packages/core/src/index.ts'
import { relayHttp } from './http.ts'
import type { Relay } from './relay.ts'
import { fakeChain, HOST_URL, honestHost, hostKey, LEDGER, listen, makeRelay, newChannel, PRICE, RELAY, sleep, SPEC, steadyHost, voucher, type HostScript } from './testkit.ts'

/**
 * Regression tests for the fourth review: each block names the finding it
 * covers. What a restart may cost is in recovery.test.ts and store.test.ts,
 * the limits and the host network guard in limits.test.ts, the SDK in
 * client.test.ts and the host in apps/host.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DONE = { n: 1000, primes: 168 }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** Let time pass for everything that asks what time it is. Timers keep running as usual. */
function pass(ms: number) {
  const now = Date.now()
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ['Date'], now })
  vi.setSystemTime(now + ms)
}

/** Sweep, and let the chain work it starts run. */
async function sweep(relay: Relay, times = 1) {
  for (let i = 0; i < times; i++) {
    await relay.sweep()
    await sleep(5)
  }
}

type Channel = { id: string; key: Keypair }

/** Run one job paid for `seconds`, and say how it ended. */
async function job(relay: Relay, { id, key }: Channel, seconds = 1, spec: JobSpec = SPEC) {
  const signer = key.publicKey()
  let st = await relay.createJob(id, signer, spec)
  for (let i = 0; i < seconds; i++) {
    const amount = BigInt(st.cumulative) + PRICE
    st = await relay.pay(st.jobId, signer, amount, voucher(key, id, amount))
  }
  return st
}

const failing: HostScript = (method, path, body) => {
  if (method === 'POST' && path === '/jobs') return { json: { jobId: body!.jobId, state: 'running', paidSeconds: body!.paidSeconds } }
  if (method === 'POST') return { json: { state: 'running', paidSeconds: body!.paidSeconds } }
  return { json: { state: 'failed', error: 'out of memory' } }
}

describe('finding 3: the relay does not remember for ever', () => {
  it('forgets ended jobs, channels it holds nothing for, and closed ones', async () => {
    const script = { current: honestHost(new Map(), { output: DONE }) }
    const { relay, open } = await makeRelay(script, { settleIdleMs: 0 })
    const [used, unused, closed] = [open(), open(), open()]
    await job(relay, used)
    await relay.createJob(unused.id, unused.key.publicKey(), SPEC)
    await job(relay, closed)
    await relay.close(closed.id, closed.key.publicKey())
    await sleep(5)
    expect(relay.counts).toEqual({ channels: 3, jobs: 3, payouts: 0 })

    pass(11 * MINUTE)
    await sweep(relay, 2) // the first drops the job nobody paid for
    expect(relay.channelView(unused.id)).toBeUndefined()
    pass(11 * MINUTE)
    await relay.announce(hostKey.publicKey(), HOST_URL)
    await sweep(relay)
    expect(relay.counts).toEqual({ channels: 2, jobs: 0, payouts: 0 })
    expect(relay.channelView(used.id)).toMatchObject({ cumulative: PRICE }) // its voucher is worth money
    expect(relay.channelView(closed.id)).toMatchObject({ closed: true })

    pass(25 * HOUR)
    await sweep(relay)
    expect(relay.counts).toEqual({ channels: 1, jobs: 0, payouts: 0 })
  })
})

describe('finding 4: a channel can always be closed', () => {
  const zero = ({ id, key }: Channel) => ({ voucher: { amount: 0n, sig: voucher(key, id, 0n) } })

  it('closes a channel nothing was charged on, with a voucher for 0 from the agent', async () => {
    const { relay, open, calls } = await makeRelay({ current: honestHost(new Map()) })
    const c = open()
    await expect(relay.close(c.id, c.key.publicKey())).rejects.toMatchObject({ status: 400, message: /holds no voucher.*cumulative 0/ })
    await expect(relay.close(c.id, c.key.publicKey(), { voucher: { amount: PRICE, sig: voucher(c.key, c.id, PRICE) } })).rejects.toMatchObject({ status: 409 })
    await expect(relay.close(c.id, c.key.publicKey(), { voucher: { amount: 0n, sig: voucher(Keypair.random(), c.id, 0n) } })).rejects.toMatchObject({ status: 401 })
    expect(calls).toEqual([])
    await expect(relay.close(c.id, c.key.publicKey(), zero(c))).resolves.toMatchObject({ closeTx: 'tx', count: 0, total: '0' })
    expect(calls).toEqual(['close 0']) // and there is nothing to anchor
    await expect(relay.close(c.id, c.key.publicKey())).resolves.toMatchObject({ closeTx: 'tx' }) // asking again changes nothing
    expect(calls).toEqual(['close 0'])
    await expect(relay.createJob(c.id, c.key.publicKey(), SPEC)).rejects.toMatchObject({ status: 400, message: /closed/ })
  })

  it('keeps trying by itself after a close that did not go through', async () => {
    const { relay, open, chain, calls } = await makeRelay({ current: honestHost(new Map(), { output: DONE }) })
    const c = open()
    await job(relay, c)
    await sleep(5)
    const { closeChannel, anchorReceipts } = chain
    chain.closeChannel = async () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:8000'))
    const refused = relay.close(c.id, c.key.publicKey())
    await expect(refused).rejects.toMatchObject({ status: 502, message: /keeps trying/ })
    await expect(refused).rejects.not.toThrow(/10\.0\.0\.7/) // what went wrong inside is for the log
    await expect(relay.createJob(c.id, c.key.publicKey(), SPEC)).rejects.toMatchObject({ status: 400 })
    chain.closeChannel = closeChannel
    chain.anchorReceipts = async () => Promise.reject(new Error('busy'))
    await sweep(relay)
    expect(calls.filter((x) => x.startsWith('close'))).toEqual([`close ${PRICE}`])
    expect(relay.channelView(c.id)).toMatchObject({ closed: false })
    chain.anchorReceipts = anchorReceipts
    await sweep(relay)
    expect(calls.slice(-2)).toEqual([`close ${PRICE}`, `anchor 1 ${PRICE}`]) // closed once, then only anchored
    expect(relay.channelView(c.id)).toMatchObject({ closed: true })
  })

  it('anchors the receipts of a channel its payer closed', async () => {
    const { relay, open, calls } = await makeRelay({ current: honestHost(new Map(), { output: DONE }) })
    const c = open()
    await job(relay, c)
    c.cfg.closeEffectiveAtLedger = LEDGER + 1
    await sweep(relay)
    expect(calls.at(-1)).toBe(`settle ${c.id} ${PRICE}`)
    c.cfg.closeEffectiveAtLedger = LEDGER // the wait is over
    await sweep(relay)
    expect(calls.at(-1)).toBe(`settle ${c.id} ${PRICE}`) // not while its agent may still be handing receipts back
    pass(2 * MINUTE)
    await sweep(relay)
    expect(calls.at(-1)).toBe(`anchor 1 ${PRICE}`)
    expect(relay.channelView(c.id)).toMatchObject({ closed: true, withdrawn: PRICE })
  })

  it('gives up on money the payer took back first, instead of trying for ever', async () => {
    const log: string[] = []
    const { relay, open, chain, calls } = await makeRelay({ current: honestHost(new Map(), { output: DONE }) }, { log: (m) => log.push(m) })
    const c = open()
    await job(relay, c)
    await sleep(5)
    chain.settleChannel = async () => Promise.reject(new Error('balance is too low'))
    Object.assign(c.cfg, { closeEffectiveAtLedger: LEDGER, deposited: 0n }) // closed and refunded while the relay was away
    pass(2 * MINUTE)
    await sweep(relay, 3)
    expect(log.some((l) => l.includes(`${PRICE} stroops are lost`))).toBe(true)
    expect(calls.at(-1)).toBe(`anchor 1 ${PRICE}`)
    expect(relay.channelView(c.id)).toMatchObject({ closed: true })
  })

  it('does not replace a longer list it anchored earlier and has since forgotten', async () => {
    const { relay, open, anchors, calls } = await makeRelay({ current: honestHost(new Map()) })
    const c = open({ withdrawn: 3n * PRICE, closeEffectiveAtLedger: LEDGER, deposited: 3n * PRICE })
    anchors.set(c.id, { root: Buffer.alloc(32, 7), count: 2, total: 3n * PRICE })
    await expect(relay.close(c.id, c.key.publicKey())).resolves.toMatchObject({ count: 2, total: (3n * PRICE).toString(), root: '07'.repeat(32) })
    expect(calls).toEqual([])
  })
})

describe('finding 5: a failed job costs nothing', () => {
  it('goes back to the voucher from before the job, pays the host nothing, and anchors nothing for it', async () => {
    const script = { current: honestHost(new Map(), { output: DONE }) as HostScript }
    const { relay, open, calls } = await makeRelay(script)
    const c = open()
    await job(relay, c)
    await sleep(5)

    script.current = failing
    const running = await job(relay, c, 3)
    expect(running).toMatchObject({ state: 'running', cumulative: (4n * PRICE).toString() })
    const failed = await relay.poll(running.jobId, c.key.publicKey())
    expect(failed).toMatchObject({ state: 'failed', stopReason: 'out of memory', paidSeconds: 0, cumulative: PRICE.toString() })
    expect(failed.receipt?.receipt).toMatchObject({ outcome: 'failed', seconds: 0, amount: '0', cumulative: PRICE.toString() })

    // The next job signs the same amounts again, and the list of receipts has no gap.
    script.current = honestHost(new Map(), { output: DONE })
    const next = await job(relay, c)
    expect(next).toMatchObject({ state: 'done', cumulative: (2n * PRICE).toString() })
    await relay.close(c.id, c.key.publicKey())
    expect(calls).toEqual([`record 0 1 ${PRICE}`, `pay ${PRICE}`, `record 0 1 ${PRICE}`, `pay ${PRICE}`, `close ${2n * PRICE}`, `anchor 2 ${2n * PRICE}`])
  })

  it('still charges what was already collected on chain because the payer was closing', async () => {
    const script = { current: honestHost(new Map()) as HostScript }
    const { relay, open, calls } = await makeRelay(script, { channelCheckMs: 0 })
    const c = open()
    const running = await job(relay, c, 2)
    c.cfg.closeEffectiveAtLedger = LEDGER + 100
    await sweep(relay)
    expect(calls).toEqual([`settle ${c.id} ${2n * PRICE}`])
    script.current = failing
    const failed = await relay.poll(running.jobId, c.key.publicKey())
    expect(failed).toMatchObject({ state: 'failed', cumulative: (2n * PRICE).toString() })
    expect(failed.receipt?.receipt).toMatchObject({ outcome: 'failed', seconds: 2, amount: (2n * PRICE).toString() }) // so the receipt says so
    await sleep(5)
    expect(calls.filter((x) => x.startsWith('pay'))).toEqual([]) // the host did not earn it
  })

  it('does not let one channel burn the host\'s time with free failures', async () => {
    const { relay, open } = await makeRelay({ current: failing })
    const c = open()
    for (let i = 0; i < 5; i++) {
      const st = await job(relay, c)
      await relay.poll(st.jobId, c.key.publicKey())
    }
    await expect(relay.createJob(c.id, c.key.publicKey(), SPEC)).rejects.toMatchObject({ status: 429 })
    const other = open()
    await expect(relay.createJob(other.id, other.key.publicKey(), SPEC)).resolves.toMatchObject({ state: 'pending' })
    pass(11_000)
    await relay.announce(hostKey.publicKey(), HOST_URL)
    await expect(relay.createJob(c.id, c.key.publicKey(), SPEC)).resolves.toMatchObject({ state: 'pending' })
  })
})

describe('finding 6: a host is never paid twice for one job', () => {
  async function withPayout(outcome: 'pending' | 'success' | 'expired' | 'unknown') {
    const log: string[] = []
    const { relay, open, chain, calls } = await makeRelay({ current: honestHost(new Map(), { output: DONE }) }, { log: (m) => log.push(m) })
    let sent = 0
    chain.payHost = async (_to, amount, onSigned) => {
      const tx = { hash: `pay-${++sent}`, maxTime: 1 }
      await onSigned(tx)
      calls.push(`pay ${amount}`)
      if (sent === 1) throw new TxUnknownError(tx, 'the RPC went away')
      return tx.hash
    }
    let now = outcome
    chain.txOutcome = async () => now
    await job(relay, open())
    await sleep(5)
    expect(calls.filter((c) => c.startsWith('pay'))).toHaveLength(1)
    await sweep(relay, 3)
    return { relay, log, sent: () => sent, become: (o: typeof outcome) => (now = o) }
  }

  it('waits while a transaction may still go through, and stops once it did', async () => {
    const { relay, sent, become } = await withPayout('pending')
    expect(sent()).toBe(1)
    expect(relay.counts.payouts).toBe(1)
    become('success')
    await sweep(relay)
    expect(sent()).toBe(1)
    expect(relay.counts.payouts).toBe(0)
  })

  it('pays again once it is certain that the first one never took effect', async () => {
    const { relay, sent } = await withPayout('expired')
    expect(sent()).toBe(2)
    expect(relay.counts.payouts).toBe(0)
  })

  it('leaves it to the operator when nobody can tell any more', async () => {
    const { relay, sent, log } = await withPayout('unknown')
    expect(sent()).toBe(1)
    expect(relay.counts.payouts).toBe(0)
    expect(log.some((l) => /gave up.*pay-1.*by hand/.test(l))).toBe(true)
  })

  it('tries a payout the chain refuses less and less often, then gives up', async () => {
    const { relay, open, chain } = await makeRelay({ current: honestHost(new Map(), { output: DONE }) })
    let tries = 0
    chain.payHost = async () => {
      tries++
      throw new TxRejectedError('op_no_destination')
    }
    await job(relay, open())
    await sleep(5)
    for (let minute = 0; minute < 120; minute++) {
      pass(MINUTE)
      await relay.sweep()
    }
    expect(tries).toBe(10)
    expect(relay.counts.payouts).toBe(0)
  })
})

describe('finding 7: one client cannot use up everyone\'s lookups of new channels', () => {
  it('limits each client, and lets the others through', async () => {
    const { relay, open, reads } = await makeRelay({ current: honestHost(new Map()) }, { newChannelLookupsPerClient: 1 })
    const flood = await Promise.allSettled(Array.from({ length: 50 }, () => relay.authorize(newChannel(), Keypair.random().publicKey(), 'flooder')))
    expect(flood.filter((r) => r.status === 'rejected' && r.reason.status === 429)).toHaveLength(45)
    expect(reads()).toBe(5)
    const c = open()
    await expect(relay.authorize(c.id, c.key.publicKey(), 'someone else')).resolves.toBeDefined()
    // A channel the relay knows already needs no lookup, so its agent is never held up.
    await expect(relay.authorize(c.id, c.key.publicKey(), 'flooder')).resolves.toBeDefined()
  })
})

describe('finding 11: a channel in use does not expire on chain', () => {
  it('extends one that has little time left, and not again right after', async () => {
    const { relay, open, calls } = await makeRelay({ current: honestHost(new Map(), { output: DONE }) }, { settleIdleMs: 0 })
    const [soon, later, empty] = [open({ liveUntilLedger: LEDGER + 20_000 }), open({ liveUntilLedger: LEDGER + 200_000 }), open({ liveUntilLedger: LEDGER + 20_000 })]
    await job(relay, soon)
    await job(relay, later)
    await relay.authorize(empty.id, empty.key.publicKey()) // nothing at stake: not the relay's to pay for
    await sweep(relay, 3)
    expect(calls.filter((c) => c.startsWith('extend'))).toEqual([`extend ${soon.id}`])
  })
})

describe('findings 16 and 19: HTTP', () => {
  async function server(opts: Parameters<typeof relayHttp>[2] = {}, relayOpts = {}) {
    const log: string[] = []
    const made = await makeRelay({ current: honestHost(new Map(), { output: DONE }) }, relayOpts)
    const url = await listen(relayHttp(made.relay, {}, { log: (m) => log.push(m), ...opts }))
    const call = async (key: Keypair, method: string, path: string, data?: unknown, headers: Record<string, string> = {}) => {
      const body = data === undefined ? '' : JSON.stringify(data)
      const res = await fetch(`${url}${path}`, { method, headers: { [AUTH_HEADER]: signRequest(key, RELAY, method, path, body), ...headers }, body: method === 'GET' ? undefined : body })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }
    return { ...made, url, call, log }
  }

  it('answers 400 to a voucher that is not one', async () => {
    const { call, open } = await server()
    const { id, key } = open()
    const { body } = await call(key, 'POST', '/jobs', { channel: id, spec: SPEC })
    const pay = (data: unknown) => call(key, 'POST', `/jobs/${body.jobId}/pay`, data)
    const sig = voucher(key, id, PRICE).toString('base64')
    for (const bad of [{}, { amount: PRICE.toString() }, { sig }, { amount: 100000, sig }, { amount: '1e5', sig }, { amount: '-1', sig }, { amount: 'x', sig }, { amount: PRICE.toString(), sig: 'AA==' }, { amount: PRICE.toString(), sig: {} }]) {
      expect(await pay(bad), JSON.stringify(bad)).toMatchObject({ status: 400 })
    }
    expect(await call(key, 'POST', `/channels/${id}/close`, { amount: '0' })).toMatchObject({ status: 400 })
    expect(await call(key, 'POST', `/channels/${id}/close`, { receipts: 'two' })).toMatchObject({ status: 400 })
    expect(await call(key, 'POST', `/channels/${id}/restore`, { have: 0, receipts: 'x', amount: '0', sig })).toMatchObject({ status: 400 })
    expect(await call(key, 'POST', '/jobs', null)).toMatchObject({ status: 400 })
    expect(await pay({ amount: PRICE.toString(), sig })).toMatchObject({ status: 200, body: { state: 'done' } })
  })

  it('tells a client whose clock is wrong, instead of just refusing it', async () => {
    const { url, open } = await server()
    const { id, key } = open()
    const at = async (offset: number) => {
      const res = await fetch(`${url}/channels/${id}`, { headers: { [AUTH_HEADER]: signRequest(key, RELAY, 'GET', `/channels/${id}`, '', Date.now() + offset) } })
      return { status: res.status, body: await res.json() }
    }
    expect(await at(-50_000)).toMatchObject({ status: 200 })
    expect(await at(-3 * MINUTE)).toEqual({ status: 401, body: { error: 'the request is dated 180 seconds in the past: check the clock of the machine that sent it' } })
    expect(await at(3 * MINUTE)).toMatchObject({ status: 401, body: { error: expect.stringContaining('180 seconds in the future') } })
  })

  it('does not tell a client what broke inside, and writes it to the log', async () => {
    const { call, open, relay, log } = await server()
    const { id, key } = open()
    vi.spyOn(relay, 'summary').mockImplementation(() => {
      throw new Error('EACCES /srv/market/state/secret.json')
    })
    expect(await call(key, 'GET', `/channels/${id}`)).toEqual({ status: 500, body: { error: 'internal error' } })
    expect(log.join('\n')).toContain('EACCES')
  })

  it('does not remember requests of signers that may not act, so they cannot fill its memory', async () => {
    const accept = vi.spyOn(ReplayGuard.prototype, 'accept')
    const { call, open, relay } = await server()
    const { id, key } = open()
    const job = (await call(key, 'POST', '/jobs', { channel: id, spec: SPEC })).body
    accept.mockClear()
    const stranger = Keypair.random()
    expect((await call(stranger, 'POST', '/hosts/announce', { url: 'http://x.example' })).status).toBe(403)
    expect((await call(stranger, 'POST', '/jobs', { channel: id, spec: SPEC })).status).toBe(401)
    expect((await call(stranger, 'POST', '/jobs', { channel: newChannel(), spec: SPEC })).status).toBe(404)
    expect((await call(stranger, 'GET', `/jobs/${job.jobId}`)).status).toBe(401)
    expect((await call(stranger, 'GET', '/jobs/none')).status).toBe(404)
    expect((await call(stranger, 'GET', `/channels/${id}`)).status).toBe(401)
    expect((await call(stranger, 'GET', '/elsewhere')).status).toBe(404)
    expect(accept).not.toHaveBeenCalled()
    expect(relay.lockCount).toBe(0)
    expect((await call(key, 'GET', `/channels/${id}`)).status).toBe(200)
    expect(accept).toHaveBeenCalledTimes(1)
  })

  it('slows down a client that sends too much, and only that one', async () => {
    const { url } = await server({ requestsPerSecond: 5, clientIpHeader: 'cf-connecting-ip' })
    const info = (ip: string) => fetch(`${url}/info`, { headers: { 'cf-connecting-ip': ip } }).then((r) => r.status)
    const statuses = await Promise.all(Array.from({ length: 30 }, () => info('198.51.100.1')))
    expect(statuses.filter((s) => s === 200).length).toBeGreaterThanOrEqual(10)
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(15)
    expect(await info('198.51.100.2')).toBe(200)
  })

  it('has no limits per client when the proxy\'s header is missing, and says so once', async () => {
    const { url, log } = await server({ requestsPerSecond: 1, clientIpHeader: 'cf-connecting-ip' })
    const statuses = await Promise.all(Array.from({ length: 20 }, () => fetch(`${url}/info`).then((r) => r.status)))
    expect(new Set(statuses)).toEqual(new Set([200]))
    expect(log).toEqual([expect.stringContaining('cf-connecting-ip')])
  })
})

describe('finding 1: a relay that is told to stop', () => {
  it('lets running jobs end, takes no more seconds or jobs, and collects its vouchers', async () => {
    const host = steadyHost()
    const { relay, open, calls } = await makeRelay({ current: host.script })
    const [busy, idle] = [open(), open()]
    const running = await job(relay, busy, 2)
    host.jobs.clear() // so the next job in line is done at once
    const other = await job(relay, idle)
    host.jobs.get(other.jobId)!.state = 'stopped'
    host.jobs.set(running.jobId, { spec: SPEC, paid: 2, state: 'running' })
    setTimeout(() => (host.jobs.get(running.jobId)!.state = 'stopped'), 300)

    const stopped = relay.shutdown({ settle: true, timeoutMs: 5_000 })
    await expect(relay.pay(running.jobId, busy.key.publicKey(), 3n * PRICE, voucher(busy.key, busy.id, 3n * PRICE))).rejects.toMatchObject({ status: 402, message: /restarting/ })
    await expect(relay.createJob(idle.id, idle.key.publicKey(), SPEC)).rejects.toMatchObject({ status: 503 })
    expect(await stopped).toEqual({ jobs: 0, uncollected: 0n, payouts: 0 })
    // The agent can still ask how its job ended.
    expect(await relay.poll(running.jobId, busy.key.publicKey())).toMatchObject({ state: 'stopped', receipt: { receipt: { seconds: 2 } } })
    expect(calls).toEqual(expect.arrayContaining([`settle ${busy.id} ${2n * PRICE}`, `settle ${idle.id} ${PRICE}`, `pay ${2n * PRICE}`, `pay ${PRICE}`]))
  })

  it('does not wait longer than it may, and says what is left', async () => {
    const { relay, open, chain } = await makeRelay({ current: steadyHost().script })
    chain.settleChannel = () => new Promise(() => undefined) // the RPC hangs
    await job(relay, open())
    const t0 = Date.now()
    expect(await relay.shutdown({ settle: true, timeoutMs: 400 })).toEqual({ jobs: 1, uncollected: PRICE, payouts: 0 })
    expect(Date.now() - t0).toBeLessThan(1500)
  })
})

describe('finding 1: vouchers do not wait for ever to be collected', () => {
  it('collects from a channel that has gone quiet, and closes one nobody uses any more', async () => {
    const { relay, open, calls } = await makeRelay({ current: honestHost(new Map(), { output: DONE }) })
    const c = open()
    await job(relay, c)
    await sweep(relay)
    calls.length = 0
    pass(6 * MINUTE)
    await sweep(relay, 2)
    expect(calls).toEqual([`settle ${c.id} ${PRICE}`]) // once
    pass(8 * 24 * HOUR)
    await sweep(relay, 2)
    expect(calls.slice(1)).toEqual([`close ${PRICE}`, `anchor 1 ${PRICE}`])
    await expect(relay.createJob(c.id, c.key.publicKey(), SPEC)).rejects.toMatchObject({ status: 400, message: /closed/ })
  })

  it('leaves a busy channel alone', async () => {
    const { relay, open, calls } = await makeRelay({ current: steadyHost().script }, { hostDeadAfterMs: HOUR })
    await job(relay, open(), 2)
    pass(6 * MINUTE)
    await sweep(relay)
    expect(calls).toEqual([])
  })
})

describe('finding 1: a relay without its records', () => {
  it('takes back only receipts it signed itself, in order, with a voucher for them', async () => {
    const fc = fakeChain()
    const script = { current: honestHost(new Map(), { output: DONE }) }
    const before = await makeRelay(script, {}, fc)
    const c = fc.open()
    const signer = c.key.publicKey()
    for (let i = 0; i < 3; i++) await job(before.relay, c)
    const receipts = before.relay.receipts(await before.relay.authorize(c.id, signer))
    const other = fc.open()
    await job(before.relay, other)
    const foreign = before.relay.receipts(await before.relay.authorize(other.id, other.key.publicKey()))

    const { relay, calls } = await makeRelay(script, {}, fc) // the same relay, restarted without a state folder
    const amount = 3n * PRICE
    const good = { have: 0, receipts, amount, sig: voucher(c.key, c.id, amount) }
    const attempt = (over: Partial<Record<keyof typeof good, unknown>>) => relay.restore(c.id, signer, { ...good, ...over } as typeof good)
    await expect(attempt({ have: 1 })).rejects.toMatchObject({ status: 409 })
    await expect(attempt({ receipts: [] })).rejects.toMatchObject({ status: 400 })
    await expect(attempt({ receipts: Array(51).fill(receipts[0]) })).rejects.toMatchObject({ status: 400 })
    await expect(attempt({ receipts: [{}] })).rejects.toMatchObject({ status: 400 })
    await expect(attempt({ receipts: [receipts[0], receipts[2]] })).rejects.toMatchObject({ status: 400, message: /follow on/ })
    await expect(attempt({ receipts: foreign })).rejects.toMatchObject({ status: 400, message: /not one this relay signed/ })
    const forged = { ...receipts[2], receipt: { ...receipts[2].receipt, amount: '1', cumulative: (2n * PRICE + 1n).toString() } }
    await expect(attempt({ receipts: [receipts[0], receipts[1], forged] })).rejects.toMatchObject({ status: 400, message: /not one this relay signed/ })
    await expect(attempt({ amount: 2n * PRICE, sig: voucher(c.key, c.id, 2n * PRICE) })).rejects.toMatchObject({ status: 400, message: /voucher must be/ })
    await expect(attempt({ sig: voucher(Keypair.random(), c.id, amount) })).rejects.toMatchObject({ status: 401 })
    expect(relay.channelView(c.id)).toMatchObject({ cumulative: 0n })

    await expect(attempt({})).resolves.toMatchObject({ cumulative: amount.toString(), receipts: 3 })
    await expect(job(relay, c)).resolves.toMatchObject({ cumulative: (4n * PRICE).toString() })
    calls.length = 0
    await expect(relay.close(c.id, signer, { receipts: 3 })).rejects.toMatchObject({ status: 409 })
    await relay.close(c.id, signer, { receipts: 4 })
    expect(calls.slice(-2)).toEqual([`close ${4n * PRICE}`, `anchor 4 ${4n * PRICE}`])
  })
})
