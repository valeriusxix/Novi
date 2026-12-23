import { xlmToStroops, type JobSpec } from '../../../packages/core/src/index.ts'

type Kind = JobSpec['kind']
const KINDS: Kind[] = ['primes', 'hash', 'generate']

/**
 * What a second of work costs a host, in stroops, from its settings: one price
 * in XLM for everything ("0.005"), or one for each kind of work, because
 * machines differ in what they are good at ("primes=0.004,hash=0.0085").
 * The host leaves kinds without a price alone.
 */
export function readPrices(text: string): (kind: Kind) => bigint | undefined {
  if (!text.includes('=')) {
    const price = xlmToStroops(text)
    return () => price
  }
  const prices = new Map<string, bigint>()
  for (const part of text.split(',')) {
    const [kind, price] = part.split('=').map((s) => s.trim())
    if (!KINDS.includes(kind as Kind) || price === undefined) throw new Error(`"${part.trim()}" is not a price: use one of ${KINDS.join(', ')}, then = and XLM a second`)
    prices.set(kind, xlmToStroops(price))
  }
  return (kind) => prices.get(kind)
}

/**
 * What a second costs a host with this many jobs on already: half as much again
 * for each, because they slow each other down.
 */
export const priceWhenBusy = (price: bigint, jobs: number): bigint => (price * BigInt(2 + jobs)) / 2n
