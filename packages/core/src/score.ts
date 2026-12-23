import type { Offer } from './seal.ts'

/** The rules of the market for picking a winner, as in zk/circuit and in words in contracts/market. */

export interface Weights {
  price: number
  rating: number
  time: number
}

export const MAX_RATING = 1000

export interface Limits {
  budget: bigint
  /** Seconds */
  maxTime: number
  weights: Weights
}

export const isWithin = (o: Offer, l: Pick<Limits, 'budget' | 'maxTime'>) => o.price <= l.budget && o.time <= l.maxTime

/** An offer's score, multiplied by 1000 * budget * maxTime so that nothing is rounded. For an offer within the limits. */
export function rawScore(o: Offer, rating: number, { budget, maxTime, weights }: Limits): bigint {
  const T = BigInt(maxTime)
  return (
    1000n * (BigInt(weights.price) * (budget - o.price) * T + BigInt(weights.time) * (T - BigInt(o.time)) * budget) +
    BigInt(weights.rating) * BigInt(rating) * budget * T
  )
}

/** The same out of 100, for people. */
export function score(o: Offer, rating: number, l: Limits): number {
  const whole = 1000n * l.budget * BigInt(l.maxTime)
  return whole === 0n ? 0 : Number((rawScore(o, rating, l) * 1000n) / whole) / 1000
}

/** The place of the best offer: the highest score within the limits, and the earliest of those if there are several. */
export function best(offers: ({ offer: Offer; rating: number } | undefined)[], limits: Limits): number | undefined {
  let winner: number | undefined
  let top = 0n
  offers.forEach((o, i) => {
    if (!o || !isWithin(o.offer, limits)) return
    const s = rawScore(o.offer, o.rating, limits)
    if (winner === undefined || s > top) [winner, top] = [i, s]
  })
  return winner
}
