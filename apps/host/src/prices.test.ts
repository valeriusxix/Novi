import { describe, expect, it } from 'vitest'
import { priceWhenBusy, readPrices } from './prices.ts'

describe('prices', () => {
  it('are one for everything, or one for each kind of work', () => {
    const flat = readPrices('0.005')
    expect([flat('primes'), flat('generate')]).toEqual([50_000n, 50_000n])
    const each = readPrices('primes=0.004, hash=0.0085')
    expect([each('primes'), each('hash'), each('generate')]).toEqual([40_000n, 85_000n, undefined])
  })

  it('are refused when they say something else than they mean', () => {
    for (const bad of ['', 'cheap', 'primes=', 'prime=0.004', 'primes=0.004,', 'primes=0.004 hash=0.0085', '-1']) expect(() => readPrices(bad), bad).toThrow()
  })

  it('go up with every job in hand', () => {
    expect([0, 1, 2].map((jobs) => priceWhenBusy(40_000n, jobs))).toEqual([40_000n, 60_000n, 80_000n])
  })
})
