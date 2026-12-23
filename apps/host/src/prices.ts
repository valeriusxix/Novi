import { WORK_KINDS, xlmToStroops, type WorkKind } from '@market/core'

/**
 * What work costs a host, in stroops for each core-second it is said to take,
 * from its settings: one price in XLM for everything ("0.05"), or one for each
 * kind of work, because machines differ in what they are good at
 * ("primes=0.04,hash=0.085"). The host leaves kinds without a price alone.
 */
export function readPrices(text: string): (kind: WorkKind) => bigint | undefined {
  if (!text.includes('=')) {
    const price = xlmToStroops(text)
    return () => price
  }
  const prices = new Map<string, bigint>()
  for (const part of text.split(',')) {
    const [kind, price] = part.split('=').map((s) => s.trim())
    if (!WORK_KINDS.includes(kind as WorkKind) || price === undefined) throw new Error(`"${part.trim()}" is not a price: use one of ${WORK_KINDS.join(', ')}, then = and XLM for a core-second`)
    prices.set(kind, xlmToStroops(price))
  }
  return (kind) => prices.get(kind)
}

/** What a host with this many jobs on already asks: half as much again for each, because they slow each other down. */
export const priceWhenBusy = (price: bigint, jobs: number): bigint => (price * BigInt(2 + jobs)) / 2n
