import { afterAll, describe, expect, it } from 'vitest'
import { best, type Limits } from '@market/core'
import { Prover, SLOTS, type Slot } from './index.ts'

const prover = new Prover()
afterAll(() => prover.close())

const tag = new Uint8Array(32).fill(3).fill(0, 0, 1)
const limits: Limits = { budget: 100n, maxTime: 1000, weights: { price: 50, rating: 30, time: 20 } }
const job = { tag, limits, budgetSalt: new Uint8Array(31).fill(5) }
const bid = (hostId: number, price: number, time: number, rating = 500): Slot => ({ hostId, rating, opened: { price: BigInt(price), time, salt: new Uint8Array(31).fill(hostId) } })
const out = (hostId: number): Slot => ({ hostId, rating: 900, out: new Uint8Array(32).fill(1) })

/** That the contract takes these proofs is checked in contracts/market and, with this very code, by the local market test. */
// A proof takes a second or two, and more on a busy machine.
describe('the prover', { timeout: 60_000 }, () => {
  it('picks the winner by the rules', async () => {
    const res = await prover.prove({ ...job, slots: [bid(4, 40, 900), bid(1, 45, 100), bid(9, 31, 950)] })
    expect(res).toMatchObject({ winner: 1, price: 45n, time: 100 })
    expect(res.proof.length).toBe(256)
  })

  it('agrees with the rules in TypeScript', async () => {
    const cases: Slot[][] = [
      [],
      [bid(1, 100, 1000)],
      [bid(1, 101, 1), bid(2, 1, 1001)],
      [out(7), bid(1, 60, 500, 100), bid(2, 60, 500, 101), bid(3, 60, 500, 101)],
      Array.from({ length: SLOTS }, (_, i) => bid(i, 90 - i, 100 + i, 1000 - 50 * i)),
    ]
    const results = await Promise.all(cases.map((slots) => prover.prove({ ...job, slots })))
    results.forEach((res, i) => {
      const expected = best(cases[i].map((s) => ('opened' in s ? { offer: s.opened, rating: s.rating } : undefined)), limits)
      expect(res.winner).toBe(expected)
      const won = expected === undefined ? undefined : cases[i][expected]
      expect([res.price, res.time]).toEqual(won && 'opened' in won ? [won.opened.price, won.opened.time] : [0n, 0])
    })
  })

  it('refuses what it cannot prove, and goes on', async () => {
    await expect(prover.prove({ ...job, tag: new Uint8Array(32).fill(255), slots: [] })).rejects.toThrow(/does not take/)
    await expect(prover.prove({ ...job, slots: Array.from({ length: SLOTS + 1 }, (_, i) => bid(i, 1, 1)) })).rejects.toThrow(/at most 16/)
    expect((await prover.prove({ ...job, slots: [bid(1, 60, 1)] })).winner).toBe(0)
  })
})
