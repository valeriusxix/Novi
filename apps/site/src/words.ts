import { stroopsToXlm, type Auction } from '../../../packages/core/src/index.ts'

export const xlm = (stroops: bigint | string) => `${stroopsToXlm(BigInt(stroops))} XLM`

export const short = (id: string, n = 4) => `${id.slice(0, n)}…${id.slice(-n)}`

const KINDS: Record<string, string> = { primes: 'Count primes', hash: 'SHA-256 chain', generate: 'Language model' }
export const kindName = (kind: string) => KINDS[kind] ?? kind

export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** Where an auction stands, in a few words. */
export function standing(a: Auction, now = Date.now() / 1000): string {
  switch (a.state) {
    case 'open':
      if (now < a.closesAt) return `Bidding, ${Math.ceil(a.closesAt - now)} s left`
      return now < a.closesAt + 120 ? 'Opening the prices' : 'Left open'
    case 'awarded':
      return 'Won, not started'
    case 'accepted':
      return 'Running'
    case 'paid':
      return `Paid for ${count(a.seconds, 'second')}`
    case 'unpaid':
      return 'Won, never paid for'
    case 'no-winner':
      return a.bids.length ? 'No bid could be used' : 'Nobody bid'
    case 'forfeited':
      return 'Winner did not show up'
  }
}

export function ago(unixSeconds: number, now = Date.now() / 1000): string {
  const s = Math.max(0, now - unixSeconds)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`
  return `${count(Math.floor(s / 86_400), 'day')} ago`
}

export const clock = (unixSeconds: number) => new Date(unixSeconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
export const day = (unixSeconds: number) => new Date(unixSeconds * 1000).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })
