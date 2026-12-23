import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { Readable } from 'node:stream'
import { Keypair, rpc } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import {
  AUTH_HEADER,
  BodyTooLargeError,
  envOr,
  jobHash,
  readBody,
  readChannel,
  ReplayGuard,
  resultHash,
  rpcServer,
  signReceipt,
  signRequest,
  TESTNET,
  verifyRequest,
  XLM_SAC_TESTNET,
  xlmToStroops,
  type JobStatus,
} from '../../../packages/core/src/index.ts'
import { MarketClient } from '../../../packages/sdk/src/index.ts'
import { Host } from '../../host/src/host.ts'
import { hostHttp } from '../../host/src/http.ts'
import { relayHttp } from './http.ts'
import { Relay, TxQueue } from './relay.ts'
import {
  AUCTIONS,
  CHANNEL_WASM,
  fakeChain,
  fakeRelay,
  fakeRpc,
  honestHost,
  hostKey,
  listen,
  makeRelay,
  newChannel,
  NO_BIDDER,
  ORDER,
  PRICE,
  RELAY,
  relayKey,
  SALT,
  scriptedMarket,
  sleep,
  SPEC,
  startJob,
  voucher,
  type HostScript,
} from './testkit.ts'

/**
 * Regression tests for the security review: each block names the finding it
 * covers. The relay talks to a scripted host through `fetchImpl`, and the
 * chain is faked.
 */

// ── 1. Channel closes under the relay ─────────────────────────────────────────

describe('finding 1: a payer cannot take back what the relay already paid out', () => {
  it('refuses a channel whose refund wait is too short to react to a close', async () => {
    const { relay, open } = await makeRelay({ current: honestHost(new Map()) })
    const { id, key } = open({ refundWaitingPeriod: 0 })
    await expect(startJob(relay, id, key.publicKey())).rejects.toMatchObject({ status: 400, message: /refund wait/ })
  })

  it('settles at once and takes no more vouchers when the payer starts a close mid-job', async () => {
    const paid = new Map<string, number>()
    const { relay, open, calls } = await makeRelay({ current: honestHost(paid) }, { channelCheckMs: 0 })
    const { id, key, cfg } = open()
    const job = await startJob(relay, id, key.publicKey())
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    await relay.pay(job.jobId, key.publicKey(), 2n * PRICE, voucher(key, id, 2n * PRICE))

    cfg.closeEffectiveAtLedger = 5000 // payer calls close_start
    // The next voucher may still be taken on the old view (payments never wait on the
    // chain); the background read it starts sees the close and settles right after.
    await relay.pay(job.jobId, key.publicKey(), 3n * PRICE, voucher(key, id, 3n * PRICE))
    await sleep(20) // let the background read and the settle run
    expect(calls).toContain(`settle ${id} ${3n * PRICE}`)
    expect(relay.channelView(id)).toMatchObject({ closing: true, withdrawn: 3n * PRICE, cumulative: 3n * PRICE })
    await expect(relay.pay(job.jobId, key.publicKey(), 4n * PRICE, voucher(key, id, 4n * PRICE))).rejects.toMatchObject({ status: 409 })
    await expect(startJob(relay, id, key.publicKey())).rejects.toMatchObject({ status: 400, message: /closing/ })
  })

  it('the watcher settles a channel whose payer starts a close between jobs', async () => {
    const { relay, open, calls } = await makeRelay({ current: honestHost(new Map(), { output: { n: 1000, primes: 168 } }) })
    const { id, key, cfg } = open()
    const job = await startJob(relay, id, key.publicKey())
    const st = await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    expect(st.state).toBe('done')

    cfg.closeEffectiveAtLedger = 5000
    await relay.sweep()
    await sleep(20)
    expect(calls).toContain(`settle ${id} ${PRICE}`)
    expect(cfg.withdrawn).toBe(PRICE)
  })

  it('rides out a short RPC outage but refuses vouchers once its view of the channel is too old', async () => {
    const paid = new Map<string, number>()
    const { relay, open, chain } = await makeRelay({ current: honestHost(paid) }, { channelCheckMs: 0, channelMaxStaleMs: 150 })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    const read = chain.readChannel
    chain.readChannel = async () => {
      throw new Error('rpc down')
    }
    await expect(relay.pay(job.jobId, key.publicKey(), 2n * PRICE, voucher(key, id, 2n * PRICE))).resolves.toMatchObject({ cumulative: (2n * PRICE).toString() })
    await sleep(200)
    await expect(relay.pay(job.jobId, key.publicKey(), 3n * PRICE, voucher(key, id, 3n * PRICE))).rejects.toMatchObject({ status: 503 })
    chain.readChannel = read
    await expect(relay.pay(job.jobId, key.publicKey(), 3n * PRICE, voucher(key, id, 3n * PRICE))).resolves.toMatchObject({ cumulative: (3n * PRICE).toString() })
  })

  it('picks up top-ups from the chain', async () => {
    const paid = new Map<string, number>()
    const { relay, open } = await makeRelay({ current: honestHost(paid) }, { channelCheckMs: 0 })
    const { id, key, cfg } = open({ deposited: PRICE })
    const job = await startJob(relay, id, key.publicKey())
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    await expect(relay.pay(job.jobId, key.publicKey(), 2n * PRICE, voucher(key, id, 2n * PRICE))).rejects.toMatchObject({ status: 402 })
    cfg.deposited = 10n * PRICE
    await relay.pay(job.jobId, key.publicKey(), 2n * PRICE, voucher(key, id, 2n * PRICE))
    expect(relay.channelView(id)?.cumulative).toBe(2n * PRICE)
  })
})

// ── 2. Vouchers kept for seconds that never ran ───────────────────────────────

describe('finding 2: a voucher only counts once the host takes the second', () => {
  it('rolls back the first voucher when the host cannot start the job, and the channel stays usable', async () => {
    const paid = new Map<string, number>()
    const script = { current: ((m, p) => (m === 'POST' && p === '/jobs' ? { status: 500, json: { error: 'down' } } : { json: {} })) as HostScript }
    const { relay, open, calls } = await makeRelay(script)
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    await expect(relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))).rejects.toMatchObject({ status: 502 })
    expect(relay.channelView(id)?.cumulative).toBe(0n)
    const failed = await relay.poll(job.jobId, key.publicKey())
    expect(failed.state).toBe('failed')
    expect(failed.receipt).toBeUndefined()

    // The agent's next job starts again from the same cumulative.
    script.current = honestHost(paid, { output: { n: 1000, primes: 168 } })
    const next = await startJob(relay, id, key.publicKey())
    expect(next.cumulative).toBe('0')
    const done = await relay.pay(next.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    expect(done.state).toBe('done')
    expect(done.receipt?.receipt.amount).toBe(PRICE.toString())
    await sleep(20) // host payouts are queued
    expect(calls.filter((c) => c.startsWith('pay'))).toEqual([`pay ${PRICE}`])
  })

  it('does not charge a second the host did not take because the job had already ended', async () => {
    const paid = new Map<string, number>()
    const script = { current: honestHost(paid) }
    const { relay, open } = await makeRelay(script)
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    // The host stopped the job before the second voucher arrived and keeps paidSeconds at 1.
    script.current = () => ({ json: { jobId: job.jobId, state: 'stopped', paidSeconds: 1, error: 'payment stopped' } })
    const st = await relay.pay(job.jobId, key.publicKey(), 2n * PRICE, voucher(key, id, 2n * PRICE))
    expect(st.state).toBe('stopped')
    expect(st.cumulative).toBe(PRICE.toString())
    expect(st.paidSeconds).toBe(1)
    expect(st.receipt?.receipt).toMatchObject({ seconds: 1, amount: PRICE.toString(), cumulative: PRICE.toString() })
  })

  it('the host does not extend a job that has already ended', () => {
    const host = new Host({ key: hostKey, graceMs: 0, now: () => 0 })
    const job = host.start('j1', { kind: 'hash', input: 'x', rounds: 2_000_000_000 }, 'aa', 1)
    job.state = 'stopped'
    expect(host.pay('j1', 2).paidSeconds).toBe(1)
    host.close()
  })
})

// ── 3. A dead or hanging host ─────────────────────────────────────────────────

describe('finding 3: a dead host cannot lock a channel', () => {
  it('times out host calls and fails the job once its paid time has long passed', async () => {
    const paid = new Map<string, number>()
    const script = { current: honestHost(paid) }
    const { relay, open, calls } = await makeRelay(script, { hostTimeoutMs: 100, hostDeadAfterMs: 100 })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))

    script.current = () => ({ hang: true }) // host accepts connections but never answers
    const early = await relay.poll(job.jobId, key.publicKey())
    expect(early.state).toBe('running') // still inside paid time: no error, keep waiting

    await sleep(1150) // 1 s paid + 100 ms grace
    const late = await relay.poll(job.jobId, key.publicKey())
    expect(late.state).toBe('failed')
    expect(late.stopReason).toMatch(/host stopped answering/)
    expect(late.receipt?.receipt.outcome).toBe('failed')
    expect(calls.some((c) => c.startsWith('pay'))).toBe(false)

    // The channel is free again: a new job and a close both go through.
    script.current = honestHost(paid)
    await expect(startJob(relay, id, key.publicKey())).resolves.toMatchObject({ state: 'pending' })
    // The failed job was not charged, so the relay holds no voucher and the agent sends one for 0.
    await expect(relay.close(id, key.publicKey(), { voucher: { amount: 0n, sig: voucher(key, id, 0n) } })).resolves.toMatchObject({ count: 0 })
  }, 10_000)
})

// ── 7. Bad results are not paid ───────────────────────────────────────────────

describe('finding 7: a host whose result does not check out is not paid', () => {
  it('marks the job failed, flags the receipt and pays nothing to the host', async () => {
    const script: { current: HostScript } = {
      current: (m, p, b) =>
        m === 'POST' && p === '/jobs'
          ? { json: { jobId: b!.jobId, state: 'done', paidSeconds: 1, output: { n: 1000, primes: 1 }, resultHash: resultHash({ n: 1000, primes: 1 }), sig: 'Z2FyYmFnZQ==' } }
          : { json: {} },
    }
    const { relay, open, calls } = await makeRelay(script)
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    const st = await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    expect(st.state).toBe('failed')
    expect(st.output).toBeUndefined()
    expect(st.receipt?.receipt.outcome).toBe('failed')
    await sleep(20)
    expect(calls.filter((c) => c.startsWith('pay'))).toEqual([])
  })

  it('a good result is paid as before', async () => {
    const { relay, open, calls } = await makeRelay({ current: honestHost(new Map(), { output: { n: 1000, primes: 168 } }) })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    const st = await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    expect(st.receipt?.receipt.outcome).toBe('done')
    await sleep(20)
    expect(calls).toEqual([`pay ${PRICE}`])
  })
})

// ── 8. Unsigned requests reaching the chain ───────────────────────────────────

describe('finding 8: only the channel key makes the relay read or keep a channel', () => {
  it('checks the signer before reading the chain, and keeps no state for strangers', async () => {
    const { relay, open, reads } = await makeRelay({ current: honestHost(new Map()) })
    const { id, key } = open()
    await expect(relay.authorize(id, null)).rejects.toMatchObject({ status: 401 })
    expect(reads()).toBe(0)
    const stranger = Keypair.random().publicKey()
    await expect(relay.authorize(id, stranger)).rejects.toMatchObject({ status: 401 })
    expect(reads()).toBe(1)
    await expect(relay.authorize(id, stranger)).rejects.toMatchObject({ status: 401 })
    expect(reads()).toBe(1) // the refusal is remembered
    expect(relay.channelView(id)).toBeUndefined()
    await expect(relay.authorize(id, key.publicKey())).resolves.toMatchObject({ channel: id })
    expect(relay.channelView(id)).toBeDefined()
  })

  it("a stranger's request at the same moment does not fail the owner's first request", async () => {
    const { relay, open } = await makeRelay({ current: honestHost(new Map()) })
    const { id, key } = open()
    const [stranger, ownerReq] = await Promise.allSettled([relay.authorize(id, Keypair.random().publicKey()), relay.authorize(id, key.publicKey())])
    expect(stranger.status).toBe('rejected')
    expect(ownerReq.status).toBe('fulfilled')
  })

  it('two first requests for a channel share one channel state', async () => {
    const { relay, open, reads } = await makeRelay({ current: honestHost(new Map()) })
    const { id, key } = open()
    const [a, b] = await Promise.all([relay.authorize(id, key.publicKey()), relay.authorize(id, key.publicKey())])
    expect(a).toBe(b)
    expect(reads()).toBe(1)
  })
})

// ── 5 and 9. HTTP: body limits and replays ────────────────────────────────────

/** POST a body in chunks (no content-length) and report the status, or 'closed' if the server hung up first. */
function postStream(url: string, headers: Record<string, string>, bytes: number): Promise<number | 'closed'> {
  return new Promise((resolve) => {
    const req = request(url, { method: 'POST', headers: { ...headers, 'transfer-encoding': 'chunked' } }, (res) => {
      res.resume()
      resolve(res.statusCode!)
    })
    req.on('error', () => resolve('closed'))
    const chunk = Buffer.alloc(16 * 1024, 120)
    let sent = 0
    const pump = () => {
      while (sent < bytes) {
        sent += chunk.length
        if (!req.write(chunk)) return void req.once('drain', pump)
      }
      req.end()
    }
    pump()
  })
}

describe('finding 5: request bodies are capped', () => {
  it('readBody stops at the limit', async () => {
    const big = Object.assign(Readable.from([Buffer.alloc(40_000), Buffer.alloc(40_000)]), { headers: {} })
    await expect(readBody(big as never, 64 * 1024)).rejects.toBeInstanceOf(BodyTooLargeError)
    const small = Object.assign(Readable.from([Buffer.from('{"a":1}')]), { headers: {} })
    await expect(readBody(small as never)).resolves.toBe('{"a":1}')
  })

  it('the relay answers 413 to a large body and 401 to an unsigned one, without reading it', async () => {
    const { relay } = await makeRelay({ current: honestHost(new Map()) })
    const url = await listen(relayHttp(relay))
    const key = Keypair.random()
    const signed = { [AUTH_HEADER]: signRequest(key, RELAY, 'POST', '/jobs', '') }
    expect(await postStream(`${url}/jobs`, signed, 4 * 1024 * 1024)).toBe(413)
    expect(await postStream(`${url}/jobs`, {}, 4 * 1024 * 1024)).toBe(401)
    const declared = await fetch(`${url}/jobs`, { method: 'POST', headers: signed, body: Buffer.alloc(200 * 1024) }).then(
      (r) => r.status,
      () => 'closed',
    )
    expect([413, 'closed']).toContain(declared)
    // Still serving afterwards.
    expect((await fetch(`${url}/info`)).status).toBe(200)
  })

  it('the host refuses requests not from the relay before reading the body, and caps the relay too', async () => {
    const host = new Host({ key: hostKey })
    const url = await listen(hostHttp(host, RELAY, NO_BIDDER))
    expect(await postStream(`${url}/jobs`, {}, 4 * 1024 * 1024)).toBe(401)
    expect(await postStream(`${url}/jobs`, { [AUTH_HEADER]: signRequest(Keypair.random(), hostKey.publicKey(), 'POST', '/jobs', '') }, 4 * 1024 * 1024)).toBe(401)
    expect(await postStream(`${url}/jobs`, { [AUTH_HEADER]: signRequest(relayKey, hostKey.publicKey(), 'POST', '/jobs', '') }, 4 * 1024 * 1024)).toBe(413)
    host.close()
  })
})

describe('finding 9: a signed request is accepted once', () => {
  it('verifyRequest with a ReplayGuard refuses a repeat', () => {
    const key = Keypair.random()
    const guard = new ReplayGuard()
    const h = signRequest(key, RELAY, 'POST', '/jobs', '{}')
    expect(verifyRequest(h, RELAY, 'POST', '/jobs', '{}', { replay: guard })).toBe(key.publicKey())
    expect(verifyRequest(h, RELAY, 'POST', '/jobs', '{}', { replay: guard })).toBeNull()
    // Two requests signed in the same millisecond still differ (random nonce).
    const now = Date.now()
    expect(signRequest(key, RELAY, 'GET', '/x', '', now)).not.toBe(signRequest(key, RELAY, 'GET', '/x', '', now))
    // Tampering with the nonce breaks the signature.
    const parts = signRequest(key, RELAY, 'GET', '/x', '').split('.')
    parts[2] = 'AAAAAAAAAAAAAAAA'
    expect(verifyRequest(parts.join('.'), RELAY, 'GET', '/x', '')).toBeNull()
  })

  it('the relay refuses a replayed POST /jobs, so it cannot knock out a pending job', async () => {
    const paid = new Map<string, number>()
    const { relay, open } = await makeRelay({ current: honestHost(paid) })
    const url = await listen(relayHttp(relay))
    const { id, key } = open()
    const body = JSON.stringify({ channel: id, ...ORDER })
    const headers = { 'content-type': 'application/json', [AUTH_HEADER]: signRequest(key, RELAY, 'POST', '/jobs', body) }
    const first = await fetch(`${url}/jobs`, { method: 'POST', headers, body })
    expect(first.status).toBe(200)
    const job = (await first.json()) as JobStatus
    const replay = await fetch(`${url}/jobs`, { method: 'POST', headers, body })
    expect(replay.status).toBe(401)
    // The agent's job was not dropped as "never paid".
    const st = await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    expect(st.state).toBe('running')
  })
})

// ── 4 and 11. The SDK does not trust the relay blindly ────────────────────────

/** The market contract that the scripted relays below sell their jobs on. */
const chain = scriptedMarket()

describe('finding 4: sync() does not adopt an unbacked cumulative', () => {
  const deposit = xlmToStroops('1')

  it('refuses an unsigned cumulative it cannot check on chain', async () => {
    const channel = newChannel()
    const url = await fakeRelay(() => ({ cumulative: (deposit - PRICE).toString(), sig: null }), { summary: false })
    const unreachable = { getLedgerEntries: async () => Promise.reject(new Error('rpc down')) } as unknown as rpc.Server
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel, key: Keypair.random(), relayKey: RELAY, server: unreachable })
    await expect(client.sync()).rejects.toThrow()
    expect(client.spent).toBe(0n)
  })

  it('refuses an unsigned cumulative that differs from the on-chain withdrawn amount', async () => {
    const channel = newChannel()
    const key = Keypair.random()
    const url = await fakeRelay(() => ({ cumulative: (deposit - PRICE).toString(), sig: null }), { summary: false })
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel, key, relayKey: RELAY, server: fakeRpc(channel, key, 0n) })
    await expect(client.sync()).rejects.toThrow(/not backed/)
    expect(client.spent).toBe(0n)
  })

  it('adopts an unsigned cumulative that matches what the channel has paid out on chain', async () => {
    const channel = newChannel()
    const key = Keypair.random()
    const url = await fakeRelay((_m, p) => (p.endsWith('/receipts') ? [] : { cumulative: (5n * PRICE).toString(), sig: null }), { summary: false })
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel, key, relayKey: RELAY, server: fakeRpc(channel, key, 5n * PRICE) })
    await client.sync()
    expect(client.spent).toBe(5n * PRICE)
  })
})

describe('finding 11: the SDK checks that the receipt describes the job it ran', () => {
  const output = { n: 1000, primes: 168 }

  /** A relay that runs the job in one second and returns `tamper(receipt)`, signed. */
  async function relayWithReceipt(channel: string, tamper: (r: Record<string, unknown>) => Record<string, unknown>) {
    const jobId = 'job-1'
    return fakeRelay((method, path) => {
      const base = { jobId, auction: 0, hostId: 0, pricePerSec: PRICE.toString(), payDueInMs: 0 }
      if (method === 'POST' && path === '/jobs') return { ...base, state: 'pending', paidSeconds: 0, cumulative: '0' }
      const receipt = signReceipt(
        relayKey,
        tamper({
          v: 1,
          channel,
          job: jobId,
          auction: 0,
          hostId: 0,
          seconds: 1,
          pricePerSec: PRICE.toString(),
          amount: PRICE.toString(),
          cumulative: PRICE.toString(),
          startedAt: 1,
          endedAt: 2,
          jobHash: chain.job(),
          resultHash: resultHash(output),
          outcome: 'done',
        }) as never,
      )
      return { ...base, state: 'done', paidSeconds: 1, cumulative: PRICE.toString(), output, resultHash: resultHash(output), receipt }
    }, { chain })
  }

  const cases: [string, (r: Record<string, unknown>) => Record<string, unknown>][] = [
    ['another job id', (r) => ({ ...r, job: 'job-2' })],
    ['another job spec', (r) => ({ ...r, jobHash: jobHash({ kind: 'primes', n: 5 }, SALT) })],
    ['another output', (r) => ({ ...r, resultHash: resultHash({ n: 1000, primes: 1 }) })],
    ['another auction', (r) => ({ ...r, auction: 1 })],
    ['another host', (r) => ({ ...r, hostId: 7 })],
    ['another outcome', (r) => ({ ...r, outcome: 'failed' })],
  ]
  for (const [name, tamper] of cases) {
    it(`refuses a receipt for ${name}`, async () => {
      const channel = newChannel()
      const client = new MarketClient({ relayUrl: await relayWithReceipt(channel, tamper), market: chain, maxPricePerSec: PRICE, channel, key: Keypair.random(), relayKey: RELAY })
      await expect(client.rentCompute(SPEC, { maxSpend: '0.01' })).rejects.toThrow(/does not describe/)
      expect(client.receipts).toHaveLength(0)
    })
  }

  it('accepts the matching receipt', async () => {
    const channel = newChannel()
    const client = new MarketClient({ relayUrl: await relayWithReceipt(channel, (r) => r), market: chain, maxPricePerSec: PRICE, channel, key: Keypair.random(), relayKey: RELAY })
    const r = await client.rentCompute(SPEC, { maxSpend: '0.01' })
    expect(r.output).toEqual(output)
    expect(client.receipts).toHaveLength(1)
  })
})

// ══ Second review ═════════════════════════════════════════════════════════════

/** A header in the right shape that names `pub` but carries someone else's signature. */
function forgedHeader(pub: string, audience: string): string {
  const parts = signRequest(Keypair.random(), audience, 'POST', '/jobs', '').split('.')
  parts[0] = pub
  return parts.join('.')
}

/** Send headers and part of a body, then drop the connection. */
function abortMidBody(url: string, header: string): Promise<void> {
  const u = new URL(url)
  return new Promise((resolve) => {
    const sock = connect(Number(u.port), u.hostname, () => {
      sock.write(`POST /jobs HTTP/1.1\r\nHost: x\r\n${AUTH_HEADER}: ${header}\r\nContent-Length: 1000\r\n\r\n{"jobId":`)
      setTimeout(() => {
        sock.destroy()
        setTimeout(resolve, 100)
      }, 50)
    })
    sock.on('error', () => resolve())
  })
}

describe('review 2, finding 1: a re-encoded copy of a request is still a replay', () => {
  const key = Keypair.random()

  it('refuses headers that are not in the exact form signRequest makes', () => {
    const h = signRequest(key, RELAY, 'POST', '/jobs', '{}')
    const [pub, ms, nonce, sig] = h.split('.')
    expect(verifyRequest(h, RELAY, 'POST', '/jobs', '{}')).toBe(key.publicKey())
    const variants = [
      [pub, `0${ms}`, nonce, sig], // leading zero in the time
      [pub, ms, nonce, sig.replace(/=+$/, '')], // padding dropped
      [pub, ms, nonce, sig.replace(/\+/g, '-').replace(/\//g, '_')], // URL-safe alphabet
      [pub.toLowerCase(), ms, nonce, sig],
    ].map((p) => p.join('.'))
    for (const v of variants) if (v !== h) expect(verifyRequest(v, RELAY, 'POST', '/jobs', '{}')).toBeNull()
  })

  it('the guard knows a request by signer and nonce, not by the header text', () => {
    const guard = new ReplayGuard()
    expect(guard.accept(key.publicKey(), 'n0nce-n0nce-n0nc')).toBe(true)
    expect(guard.accept(key.publicKey(), 'n0nce-n0nce-n0nc')).toBe(false)
    expect(guard.accept(key.publicKey(), 'other-nonce-0000')).toBe(true)
  })

  it('the relay refuses a replay of POST /jobs with a leading zero in the time', async () => {
    const { relay, open } = await makeRelay({ current: honestHost(new Map()) })
    const url = await listen(relayHttp(relay))
    const { id, key: ck } = open()
    const body = JSON.stringify({ channel: id, ...ORDER })
    const h = signRequest(ck, RELAY, 'POST', '/jobs', body)
    const send = (header: string) => fetch(`${url}/jobs`, { method: 'POST', headers: { [AUTH_HEADER]: header }, body }).then((r) => r.status)
    expect(await send(h)).toBe(200)
    const [p, ms, n, sg] = h.split('.')
    expect(await send([p, `0${ms}`, n, sg].join('.'))).toBe(401)
    expect(await send([p, ms, n, sg.replace(/=+$/, '')].join('.'))).toBe(401)
  })
})

describe('review 2, finding 2: a dropped upload cannot crash the host or the relay', () => {
  it('survives a client that hangs up halfway through the body', async () => {
    const rejections: unknown[] = []
    const onRejection = (e: unknown) => rejections.push(e)
    process.on('unhandledRejection', onRejection)
    try {
      const host = new Host({ key: hostKey })
      const hostUrl = await listen(hostHttp(host, RELAY, NO_BIDDER))
      await abortMidBody(hostUrl, forgedHeader(RELAY, hostKey.publicKey()))
      expect((await fetch(`${hostUrl}/info`)).status).toBe(200)
      host.close()

      const { relay } = await makeRelay({ current: honestHost(new Map()) })
      const relayUrl = await listen(relayHttp(relay))
      await abortMidBody(relayUrl, forgedHeader(Keypair.random().publicKey(), RELAY))
      expect((await fetch(`${relayUrl}/info`)).status).toBe(200)
      await sleep(50)
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })
})

describe('review 2, finding 3: a host that keeps saying "running" cannot hold a channel', () => {
  it('ends the job once paid time plus the grace has passed, whatever the host says', async () => {
    const paid = new Map<string, number>()
    const script = { current: honestHost(paid) } // answers "running" for ever
    const { relay, open, calls } = await makeRelay(script, { hostDeadAfterMs: 100 })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    expect((await relay.poll(job.jobId, key.publicKey())).state).toBe('running')

    await sleep(1150)
    await relay.sweep() // the background check ends it, with no agent around
    const st = await relay.poll(job.jobId, key.publicKey())
    expect(st.state).toBe('failed')
    expect(st.stopReason).toMatch(/did not stop/)
    expect(st.receipt?.receipt.outcome).toBe('failed')
    await sleep(20)
    expect(calls.some((c) => c.startsWith('pay'))).toBe(false)
    await expect(startJob(relay, id, key.publicKey())).resolves.toMatchObject({ state: 'pending' })
  }, 10_000)
})

describe('review 2, finding 4: a stalled RPC cannot hold up payments or hide a close', () => {
  it('rpcServer sets a request timeout', async () => {
    const silent = createServer(() => undefined) // accepts, never answers
    const url = await listen(silent)
    const t0 = Date.now()
    await expect(rpcServer(url, 300).getHealth()).rejects.toThrow()
    expect(Date.now() - t0).toBeLessThan(5_000)
  })

  it('a payment does not wait on a hanging chain read', async () => {
    const paid = new Map<string, number>()
    const { relay, open, chain } = await makeRelay({ current: honestHost(paid) }, { channelCheckMs: 0, chainTimeoutMs: 5_000 })
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    const read = chain.readChannel
    chain.readChannel = () => new Promise(() => undefined) // hangs
    const t0 = Date.now()
    const st = await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    expect(st.cumulative).toBe(PRICE.toString())
    expect(Date.now() - t0).toBeLessThan(500)
    chain.readChannel = read
  })

  it('a sweep settles a closing channel while another channel\'s read hangs', async () => {
    const { relay, open, chain, calls } = await makeRelay(
      { current: honestHost(new Map(), { output: { n: 1000, primes: 168 } }) },
      { chainTimeoutMs: 10_000 },
    )
    const slow = open()
    const closing = open()
    for (const c of [slow, closing]) {
      const job = await startJob(relay, c.id, c.key.publicKey())
      await relay.pay(job.jobId, c.key.publicKey(), PRICE, voucher(c.key, c.id, PRICE))
    }
    closing.cfg.closeEffectiveAtLedger = 5000
    const read = chain.readChannel
    chain.readChannel = (ch) => (ch === slow.id ? new Promise(() => undefined) : read(ch))
    void relay.sweep()
    await sleep(100)
    expect(calls).toContain(`settle ${closing.id} ${PRICE}`)
    chain.readChannel = read
  })

  it('settles go ahead of queued host payouts', async () => {
    const q = new TxQueue()
    const order: string[] = []
    const slow = (label: string) => () => new Promise<string>((r) => setTimeout(() => (order.push(label), r(label)), 30))
    const runs = [q.run(slow('pay 1'), false), q.run(slow('pay 2'), false), q.run(slow('pay 3'), false), q.run(slow('settle'), true)]
    await Promise.all(runs)
    expect(order).toEqual(['pay 1', 'settle', 'pay 2', 'pay 3'])
    await q.idle()
  })
})

describe('review 2, finding 5: an empty MARKET_RPC_URL means "use the default"', () => {
  it('envOr and rpcServer fall back on empty values', () => {
    process.env.MARKET_TEST_EMPTY = '  '
    expect(envOr('MARKET_TEST_EMPTY', 'fallback')).toBe('fallback')
    delete process.env.MARKET_TEST_EMPTY
    expect(() => rpcServer('')).not.toThrow()
    expect(() => rpcServer(undefined)).not.toThrow()
  })
  // The MCP server itself is started with MARKET_RPC_URL="" in flow.test.ts.
})

describe('review 2, finding 6: only contracts running the channel code are accepted', () => {
  it('refuses a look-alike contract and a non-wasm contract', async () => {
    const { relay, open } = await makeRelay({ current: honestHost(new Map()) })
    const fake = open({ wasmHash: 'ee'.repeat(32) })
    await expect(startJob(relay, fake.id, fake.key.publicKey())).rejects.toMatchObject({ status: 400, message: /not a payment channel this market uses/ })
    const sac = open({ wasmHash: undefined })
    await expect(startJob(relay, sac.id, sac.key.publicKey())).rejects.toMatchObject({ status: 400, message: /not a payment channel this market uses/ })
    expect(relay.channelView(fake.id)).toBeUndefined()
  })

  it('readChannel reports the wasm hash the contract runs', async () => {
    const channel = newChannel()
    const key = Keypair.random()
    expect((await readChannel(fakeRpc(channel, key, 0n, CHANNEL_WASM), channel)).wasmHash).toBe(CHANNEL_WASM)
    expect((await readChannel(fakeRpc(channel, key, 0n), channel)).wasmHash).toBeUndefined()
  })

  it('the relay will not start without the channel wasm hash', () => {
    const fc = fakeChain()
    expect(() => new Relay({ key: relayKey, chain: fc.chain, auctions: AUCTIONS, token: XLM_SAC_TESTNET, passphrase: TESTNET.passphrase, channelWasmHash: '' })).toThrow()
  })
})

describe('review 2, finding 7: the SDK never signs past max_spend, whatever the relay reports', () => {
  it('stops at the budget when the relay takes every voucher but reports no paid seconds', async () => {
    const channel = newChannel()
    const vouchers: bigint[] = []
    let polls = 0
    const url = await fakeRelay((method, path, body) => {
      const base = { jobId: 'job-1', auction: 0, hostId: 0, pricePerSec: PRICE.toString(), paidSeconds: 0, payDueInMs: 0 }
      if (method === 'POST' && path === '/jobs') return { ...base, state: 'pending', cumulative: '0' }
      if (method === 'POST') {
        vouchers.push(BigInt(String(body.amount)))
        return { ...base, state: 'running', cumulative: String(body.amount) }
      }
      polls++
      return polls > 5 ? { ...base, state: 'failed', cumulative: String(vouchers.at(-1) ?? 0n) } : { ...base, state: 'running', cumulative: '0' }
    }, { chain })
    // A long pay-ahead lets the client's own clock allow every second at once, so only the budget stops it.
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel, key: Keypair.random(), relayKey: RELAY, pollMs: 10, payAheadMs: 10_000 })
    await expect(client.rentCompute(SPEC, { maxSpend: '0.03' })).rejects.toThrow()
    expect(vouchers).toEqual([PRICE, 2n * PRICE, 3n * PRICE])
    expect(client.spent).toBe(3n * PRICE)
  })
})

describe('review 2, finding 8: requests that are refused leave nothing behind and are rate limited', () => {
  it('refused requests take no lock and keep no state; a bad channel id never reaches the chain', async () => {
    const { relay, open, reads } = await makeRelay({ current: honestHost(new Map()) })
    for (let i = 0; i < 5; i++) {
      await expect(startJob(relay, newChannel(), Keypair.random().publicKey())).rejects.toBeTruthy()
      await expect(relay.close(newChannel(), Keypair.random().publicKey())).rejects.toBeTruthy()
    }
    expect(relay.lockCount).toBe(0)
    const before = reads()
    await expect(startJob(relay, 'not-a-channel', Keypair.random().publicKey())).rejects.toMatchObject({ status: 400 })
    expect(reads()).toBe(before)
    // A normal job leaves no lock behind either.
    const { id, key } = open()
    await startJob(relay, id, key.publicKey())
    await sleep(0)
    expect(relay.lockCount).toBe(0)
  })

  it('remembers a channel that failed a lookup, for a while', async () => {
    const { relay, reads } = await makeRelay({ current: honestHost(new Map()) })
    const missing = newChannel()
    const signer = Keypair.random().publicKey()
    await expect(relay.authorize(missing, signer)).rejects.toMatchObject({ status: 404 })
    const n = reads()
    await expect(relay.authorize(missing, signer)).rejects.toMatchObject({ status: 404 })
    expect(reads()).toBe(n)
  })

  it('limits lookups of channels it has never seen', async () => {
    const { relay, reads } = await makeRelay({ current: honestHost(new Map()) }, { newChannelLookupsPerSec: 3 })
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => relay.authorize(newChannel(), Keypair.random().publicKey())))
    const limited = results.filter((r) => r.status === 'rejected' && (r.reason as { status?: number }).status === 429)
    expect(limited.length).toBeGreaterThanOrEqual(7)
    expect(reads()).toBeLessThanOrEqual(3)
  })

  it('announces from unknown keys re-read the registry at most every few seconds', async () => {
    const { relay, hostReads } = await makeRelay({ current: honestHost(new Map()) })
    const n = hostReads()
    for (let i = 0; i < 10; i++) await expect(relay.announce(Keypair.random().publicKey(), 'http://x.test')).rejects.toMatchObject({ status: 403 })
    expect(hostReads()).toBe(n)
  })
})

describe('review 2, finding 9: a signed request only works for the party it was signed for', () => {
  it('a host refuses a relay request that was signed for another host', async () => {
    const hostB = new Host({ key: Keypair.random() })
    const url = await listen(hostHttp(hostB, RELAY, NO_BIDDER))
    const body = JSON.stringify({ jobId: 'j-forwarded', spec: SPEC, paidSeconds: 1 })
    const forHostA = signRequest(relayKey, hostKey.publicKey(), 'POST', '/jobs', body)
    const res = await fetch(`${url}/jobs`, { method: 'POST', headers: { [AUTH_HEADER]: forHostA }, body })
    expect(res.status).toBe(401)
    expect(() => hostB.get('j-forwarded')).toThrow(/unknown job/)
    hostB.close()
  })

  it('the relay refuses a request signed for another relay', async () => {
    const { relay, open } = await makeRelay({ current: honestHost(new Map()) })
    const url = await listen(relayHttp(relay))
    const { id, key } = open()
    const body = JSON.stringify({ channel: id, ...ORDER })
    const other = signRequest(key, Keypair.random().publicKey(), 'POST', '/jobs', body)
    expect((await fetch(`${url}/jobs`, { method: 'POST', headers: { [AUTH_HEADER]: other }, body })).status).toBe(401)
  })
})

describe('review 2, finding 10: the SDK checks the relay key against the channel', () => {
  it('refuses a relay whose /info key is not the channel payee on chain', async () => {
    const channel = newChannel()
    const key = Keypair.random()
    const impostor = Keypair.random().publicKey()
    const url = await fakeRelay(() => ({}), { infoKey: impostor })
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel, key, server: fakeRpc(channel, key, 0n) })
    await expect(client.rentCompute(SPEC, { maxSpend: '0.01' })).rejects.toThrow(/this channel pays/)
  })

  it('refuses a relay whose /info key is not the pinned key', async () => {
    const channel = newChannel()
    const url = await fakeRelay(() => ({}), { infoKey: Keypair.random().publicKey() })
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel, key: Keypair.random(), relayKey: RELAY })
    await expect(client.sync()).rejects.toThrow(/this channel pays/)
  })

  it('accepts the payee read from the chain', async () => {
    const channel = newChannel()
    const key = Keypair.random()
    const url = await fakeRelay(() => ({}))
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel, key, server: fakeRpc(channel, key, 0n) })
    await expect(client.relayPublicKey()).resolves.toBe(RELAY)
  })
})

describe('review 3, finding 1: unpaid jobs cannot fill every relay slot', () => {
  it('only gives a slot to a job that is paid for, and the sweep drops one nobody paid for', async () => {
    const { relay, open } = await makeRelay({ current: honestHost(new Map()) }, { maxActiveJobs: 1, pendingTimeoutMs: 50 })
    const a = open()
    const b = open()
    const ja = await startJob(relay, a.id, a.key.publicKey()) // never paid
    const jb = await startJob(relay, b.id, b.key.publicKey())
    await expect(relay.pay(jb.jobId, b.key.publicKey(), PRICE, voucher(b.key, b.id, PRICE))).resolves.toMatchObject({ state: 'running' })
    // Now the slot is taken, for a job that is new and for one that wants to start.
    const c = open()
    await expect(startJob(relay, c.id, c.key.publicKey())).rejects.toMatchObject({ status: 503 })
    await expect(relay.pay(ja.jobId, a.key.publicKey(), PRICE, voucher(a.key, a.id, PRICE))).rejects.toMatchObject({ status: 503 })
    await sleep(80)
    await relay.sweep()
    const st = await relay.poll(ja.jobId, a.key.publicKey())
    expect(st.state).toBe('failed')
    expect(st.stopReason).toMatch(/never paid/)
  })
})

describe('review 3, finding 2: a failed host payout is retried', () => {
  it('keeps the payout and pays it on the next sweep', async () => {
    const { relay, open, chain, calls } = await makeRelay({ current: honestHost(new Map(), { output: { n: 1000, primes: 168 } }) })
    const realPay = chain.complete
    let fails = 1
    chain.complete = async (...args) => {
      if (fails-- > 0) throw new Error('rpc down')
      return realPay(...args)
    }
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    await sleep(20)
    expect(calls.filter((c) => c.startsWith('pay'))).toEqual([])
    await relay.sweep()
    expect(calls.filter((c) => c.startsWith('pay'))).toEqual([`pay ${PRICE}`])
    await relay.sweep()
    expect(calls.filter((c) => c.startsWith('pay'))).toEqual([`pay ${PRICE}`])
  })
})

describe('review 3, finding 3: the SDK keeps a job when the relay takes no more seconds', () => {
  it('stops paying on a 402 and waits for the job to end instead of dropping it', async () => {
    const channel = newChannel()
    const seen: string[] = []
    const url = await fakeRelay((method, path, body) => {
      seen.push(method)
      const base = { jobId: 'job-1', auction: 0, hostId: 0, pricePerSec: PRICE.toString(), paidSeconds: 1, payDueInMs: 0 }
      if (method === 'POST' && path === '/jobs') return { ...base, paidSeconds: 0, state: 'pending', cumulative: '0' }
      if (method === 'POST' && body.amount === PRICE.toString()) return { ...base, state: 'running', cumulative: PRICE.toString() }
      if (method === 'POST') return { __status: 402, error: 'this relay runs a job for at most 1 seconds' }
      return { ...base, state: 'done', cumulative: PRICE.toString() }
    }, { chain })
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel, key: Keypair.random(), relayKey: RELAY, pollMs: 10 })
    await expect(client.rentCompute(SPEC, { maxSpend: '0.05' })).rejects.toThrow(/without a receipt/)
    expect(seen.at(-1)).toBe('GET') // it went on to read the job after the 402
    expect(client.spent).toBe(PRICE)
  })
})

describe('security review, finding 3: the SDK keeps its own price limit and clock', () => {
  const relayThatBills = (price: bigint, vouchers: bigint[], endAfterMs: number) => {
    const t0 = Date.now()
    return fakeRelay((method, path, body) => {
      const base = { jobId: 'job-1', auction: 0, hostId: 0, pricePerSec: price.toString(), paidSeconds: 0, payDueInMs: 0 }
      if (method === 'POST' && path === '/jobs') return { ...base, state: 'pending', cumulative: '0' }
      if (method === 'POST') {
        vouchers.push(BigInt(String(body.amount)))
        return { ...base, state: 'running', cumulative: String(body.amount) }
      }
      return Date.now() - t0 > endAfterMs ? { ...base, state: 'failed', cumulative: String(vouchers.at(-1) ?? 0n) } : { ...base, state: 'running', cumulative: String(vouchers.at(-1) ?? 0n) }
    }, { chain })
  }

  it('refuses a price above its limit before signing anything, even if it is on chain', async () => {
    const vouchers: bigint[] = []
    const url = await relayThatBills(PRICE * 10n, vouchers, 100)
    chain.price = PRICE * 10n
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel: newChannel(), key: Keypair.random(), relayKey: RELAY, pollMs: 10 })
    await expect(client.rentCompute(SPEC, { maxSpend: '1' })).rejects.toThrow(/more than/)
    chain.price = PRICE
    expect(vouchers).toEqual([])
  })

  it('refuses a price, a host or a job that is not the one on chain, before signing anything', async () => {
    const vouchers: bigint[] = []
    const url = await relayThatBills(PRICE / 2n, vouchers, 100)
    const market = { ...chain, auction: async () => ({ ...(await chain.auction()), job: 'ab'.repeat(32) }) }
    const client = (on: typeof market) => new MarketClient({ relayUrl: url, market: on, maxPricePerSec: PRICE, channel: newChannel(), key: Keypair.random(), relayKey: RELAY, pollMs: 10 })
    await expect(client(chain).rentCompute(SPEC, { maxSpend: '1' })).rejects.toThrow(/but on chain auction 0 went to 0 at 100000/)
    await expect(client(market).rentCompute(SPEC, { maxSpend: '1' })).rejects.toThrow(/was not for this job/)
    expect(vouchers).toEqual([])
  })

  it('does not pay faster than real time when the relay says a second is always due', async () => {
    const vouchers: bigint[] = []
    const url = await relayThatBills(PRICE, vouchers, 600)
    const client = new MarketClient({ relayUrl: url, market: chain, maxPricePerSec: PRICE, channel: newChannel(), key: Keypair.random(), relayKey: RELAY, pollMs: 10 })
    await expect(client.rentCompute(SPEC, { maxSpend: '1' })).rejects.toThrow()
    // In 0.6 seconds the client signs the first second and at most the next one it pays ahead for.
    expect(vouchers.length).toBeLessThanOrEqual(2)
  })
})

describe('security review, finding 6: one running job per visitor', () => {
  it('refuses a second running job from the same address, and takes one from another', async () => {
    const paid = new Map<string, number>()
    const { relay, open } = await makeRelay({ current: honestHost(paid) }, { maxActiveJobs: 3 })
    const a = open()
    const b = open()
    const c = open()
    const ja = await startJob(relay, a.id, a.key.publicKey(), {}, '203.0.113.7')
    await relay.pay(ja.jobId, a.key.publicKey(), PRICE, voucher(a.key, a.id, PRICE))
    await expect(startJob(relay, b.id, b.key.publicKey(), {}, '203.0.113.7')).rejects.toMatchObject({ status: 429 })
    await expect(startJob(relay, c.id, c.key.publicKey(), {}, '198.51.100.2')).resolves.toMatchObject({ state: 'pending' })
  })
})

describe('security review, finding 2: a host that says "stopped" early is not paid', () => {
  it('counts a stop before the paid time ran out as a failed job, which costs nothing', async () => {
    const paid = new Map<string, number>()
    const script = { current: honestHost(paid) }
    const { relay, open, calls } = await makeRelay(script)
    const { id, key } = open()
    const job = await startJob(relay, id, key.publicKey())
    await relay.pay(job.jobId, key.publicKey(), PRICE, voucher(key, id, PRICE))
    await relay.pay(job.jobId, key.publicKey(), 2n * PRICE, voucher(key, id, 2n * PRICE))
    // Two seconds are paid; the host claims it stopped right away.
    script.current = (method, path) => {
      const jobId = path.match(/^\/jobs\/([\w-]+)/)![1]
      return { json: { jobId, state: 'stopped', paidSeconds: paid.get(jobId) } }
    }
    const st = await relay.poll(job.jobId, key.publicKey())
    expect(st.state).toBe('failed')
    expect(st.stopReason).toMatch(/before the paid time/)
    await sleep(20)
    expect(calls.some((c) => c.startsWith('pay'))).toBe(false)
  })
})

describe('security review finding 15: the SDK wants https for a relay elsewhere', () => {
  it('refuses plain http to another machine, unless allowed', async () => {
    const { checkRelayUrl } = await import('../../../packages/sdk/src/index.ts')
    expect(() => checkRelayUrl('http://relay.example.com', false)).toThrow(/plain http/)
    expect(checkRelayUrl('http://relay.example.com/', true)).toBe('http://relay.example.com')
    expect(checkRelayUrl('https://relay.example.com/', false)).toBe('https://relay.example.com')
    expect(checkRelayUrl('http://127.0.0.1:8787', false)).toBe('http://127.0.0.1:8787')
    expect(checkRelayUrl('http://localhost:8787', false)).toBe('http://localhost:8787')
    expect(() => checkRelayUrl('ftp://relay.example.com', true)).toThrow(/https/)
    expect(() => checkRelayUrl('not a url', false)).toThrow(/valid URL/)
  })
})
