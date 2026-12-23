import { afterAll, describe, expect, it } from 'vitest'
import { bidCommitment } from '../../core/src/index.ts'
import { Prover, SLOTS, type Slot } from './index.ts'

const prover = new Prover()
afterAll(() => prover.close())

const tag = new Uint8Array(32).fill(3).fill(0, 0, 1)
const bid = (hostId: number, price: bigint): Slot => ({ hostId, opened: { price, salt: new Uint8Array(31).fill(hostId) } })

/** That the contract takes these proofs is checked in contracts/market and, with this very code, by the local market test. */
// A proof takes about a second, and more on a busy machine.
describe('the prover', { timeout: 60_000 }, () => {
  it('clears by the rules', async () => {
    const res = await prover.prove({ tag, maxPrice: 100n, slots: [bid(4, 40n), bid(1, 25n), bid(9, 31n)] })
    expect(res).toMatchObject({ winner: 1, price: 31n })
    expect(res.proof.length).toBe(256)
  })

  it('works on several at once', async () => {
    const [alone, dear, none, broken] = await Promise.all([
      prover.prove({ tag, maxPrice: 100n, slots: [bid(1, 60n)] }),
      prover.prove({ tag, maxPrice: 100n, slots: [bid(1, 160n)] }),
      prover.prove({ tag, maxPrice: 100n, slots: [] }),
      prover.prove({ tag, maxPrice: 100n, slots: [{ hostId: 2, unreadable: bidCommitment({ tag, hostId: 2 }, { price: 1n, salt: new Uint8Array(31) }) }, bid(1, 60n), bid(3, 70n)] }),
    ])
    expect(alone).toMatchObject({ winner: 0, price: 100n })
    expect(dear).toMatchObject({ winner: undefined, price: 0n })
    expect(none.winner).toBeUndefined()
    expect(broken).toMatchObject({ winner: 1, price: 70n })
  })

  it('refuses what it cannot prove, and goes on', async () => {
    await expect(prover.prove({ tag: new Uint8Array(32).fill(255), maxPrice: 1n, slots: [] })).rejects.toThrow(/does not take/)
    await expect(prover.prove({ tag, maxPrice: 1n, slots: Array.from({ length: SLOTS + 1 }, (_, i) => bid(i, 1n)) })).rejects.toThrow(/at most 8/)
    expect((await prover.prove({ tag, maxPrice: 100n, slots: [bid(1, 60n)] })).winner).toBe(0)
  })
})
