import { Keypair } from '@stellar/stellar-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TxRejectedError, TxUnknownError, type SentTx } from '@market/core'
import { MAX_FEE, Sponsors, sponsorsOf } from './sponsor.ts'

const accounts = sponsorsOf(Keypair.random(), 3)
/** Work that goes on until it is told to end. */
let running: { name: string; payer: string; end: (outcome?: Partial<SentTx> | Error) => void }[]
const begin = (s: Sponsors, name: string, urgent = false) =>
  s.send(urgent, (payer) => new Promise<SentTx>((resolve, reject) => running.push({ name, payer: payer.publicKey(), end: (o = {}) => (o instanceof Error ? reject(o) : resolve({ hash: name, fee: 100, ...o })) })))
const settle = () => new Promise((r) => setImmediate(r))

beforeEach(() => void (running = []))
afterEach(() => vi.useRealTimers())

describe('the accounts that pay fees', () => {
  it('work at the same time, each on one call at once', async () => {
    const s = new Sponsors({ accounts, feesPerDay: 1e9 })
    const all = ['a', 'b', 'c', 'd'].map((n) => begin(s, n))
    await settle()
    expect(running.map((r) => r.name)).toEqual(['a', 'b', 'c'])
    expect(new Set(running.map((r) => r.payer)).size).toBe(3)
    const [first] = running
    first.end()
    await settle()
    expect(running.at(-1)).toMatchObject({ name: 'd', payer: first.payer })
    running.forEach((r) => r.end())
    await Promise.all(all)
  })

  it('let what cannot wait go first, and tell the others at once when the line is full', async () => {
    const s = new Sponsors({ accounts, feesPerDay: 1e9, waitingEach: 2 })
    // One client sends far more than there is room for.
    const flood = Array.from({ length: 40 }, (_, i) => begin(s, `flood ${i}`))
    const told = await Promise.all(flood.slice(9).map((p) => p.catch((e: Error & { status?: number }) => e.status)))
    expect(told).toEqual(Array(31).fill(503)) // three at work and six in line
    const deliver = begin(s, 'deliver', true)
    await settle()
    running[0].end()
    await settle()
    expect(running.at(-1)!.name).toBe('deliver')
    for (let i = 0; i < running.length; i++) {
      running[i].end()
      await settle()
    }
    await expect(deliver).resolves.toMatchObject({ hash: 'deliver' })
    await Promise.all(flood.slice(0, 9))
  })

  it('keep to a budget for the day, with some of it left for what cannot wait', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 1, 12) })
    const s = new Sponsors({ accounts, feesPerDay: 1000 })
    const spend = (urgent: boolean, outcome: Partial<SentTx> | Error) => {
      const done = begin(s, 'x', urgent)
      return settle().then(() => (running.at(-1)?.end(outcome), done))
    }
    await spend(false, { fee: 700 })
    // What failed on chain was paid for as well.
    await expect(spend(false, new TxRejectedError('failed', 'x', 'state', 100))).rejects.toThrow('failed')
    expect(s.spentToday()).toBe(800)
    await expect(begin(s, 'x')).rejects.toMatchObject({ status: 503 })
    await spend(true, { fee: 200 })
    await expect(begin(s, 'x', true)).rejects.toMatchObject({ status: 503 })
    vi.setSystemTime(Date.UTC(2027, 0, 2, 0, 1))
    expect(s.spentToday()).toBe(0)
    await expect(spend(false, new TxUnknownError({ hash: 'x', maxTime: 1 }, 'no answer'))).rejects.toThrow('not known')
    expect(s.spentToday()).toBe(MAX_FEE)
  })

  it('keep to that budget also for the calls that were in line when it ran out', async () => {
    const s = new Sponsors({ accounts: accounts.slice(0, 1), feesPerDay: 1000 })
    const [first, ...rest] = [begin(s, 'first', true), begin(s, 'second', true), begin(s, 'third', true)].map((p) => p.then((r) => r.hash, (e: { status?: number }) => e.status))
    await settle()
    running[0].end({ fee: 1000 })
    expect(await first).toBe('first')
    await settle()
    expect(running).toHaveLength(1)
    expect(await Promise.all(rest)).toEqual([503, 503])
    // The account that paid is free again, and not lost with the calls that were turned away.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86_400_000 })
    const next = begin(s, 'next')
    await settle()
    running.at(-1)!.end()
    expect((await next).hash).toBe('next')
  })

  it('go on with the budget of the day after a restart, and are careful until they know what is left of it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 1, 12) })
    let history: () => Promise<number> = async () => Promise.reject(new Error('no answer'))
    const restarted = () => new Sponsors({ accounts, feesPerDay: 1000, spentBefore: () => history() })
    const spend = async (s: Sponsors, urgent: boolean, fee: number) => {
      const done = begin(s, 'x', urgent)
      await settle()
      running.at(-1)?.end({ fee })
      return done
    }
    const s = restarted()
    await expect(s.learn()).rejects.toThrow('no answer')
    await expect(begin(s, 'x')).rejects.toMatchObject({ status: 503, message: expect.stringContaining('just started') })
    await spend(s, true, 200)
    await expect(begin(s, 'x', true)).rejects.toMatchObject({ status: 503 }) // that was the last fifth

    history = async () => 700
    await s.learn()
    await s.learn() // counts once
    expect(s.spentToday()).toBe(900)
    await expect(begin(s, 'x')).rejects.toMatchObject({ status: 503 })
    await spend(s, true, 100)
    await expect(begin(s, 'x', true)).rejects.toMatchObject({ status: 503 })

    // However often it is started again.
    history = async () => 1000
    for (let i = 0; i < 3; i++) {
      const again = restarted()
      await again.learn()
      await expect(begin(again, 'x', true)).rejects.toMatchObject({ status: 503 })
    }
    vi.setSystemTime(Date.UTC(2027, 0, 2, 0, 1))
    await spend(s, false, 1)
    expect(s.spentToday()).toBe(1)
  })

  it('are always the same for one secret, and others for another', () => {
    const secret = Keypair.random()
    expect(sponsorsOf(secret, 2).map((k) => k.publicKey())).toEqual(sponsorsOf(secret, 3).slice(0, 2).map((k) => k.publicKey()))
    expect(sponsorsOf(secret, 1)[0].publicKey()).not.toBe(sponsorsOf(Keypair.random(), 1)[0].publicKey())
  })
})
