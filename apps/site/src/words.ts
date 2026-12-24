import { stroopsToXlm, type Job } from '@market/core'

export const xlm = (stroops: bigint | string) => `${stroopsToXlm(BigInt(stroops))} XLM`

export const short = (id: string, n = 4) => `${id.slice(0, n)}…${id.slice(-n)}`

const KINDS: Record<string, string> = { primes: 'Prime count', hash: 'Hash chain', generate: 'Text generation', custom: 'Custom work' }
/** Whoever posts a job can write any word for its kind, also one that every object in JavaScript has, like `constructor`. */
export const kindName = (kind: string) => (Object.hasOwn(KINDS, kind) ? KINDS[kind] : kind)

export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** A length of time in the unit people would use. */
export function span(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 120) return count(s, 'second')
  if (s < 7200) return count(Math.round(s / 60), 'minute')
  if (s < 2 * 86_400) return count(Math.round(s / 3600), 'hour')
  return count(Math.round(s / 86_400), 'day')
}

/** 59 s, 12:04, 3 h 20 min: for a clock that counts down. */
export function countdown(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds))
  if (s < 60) return `${s}`
  if (s < 3600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
}

/** Where a job stands, in a few words. */
export function standing(j: Job, now = Date.now() / 1000): string {
  switch (j.state) {
    case 'open':
      return now < j.terms.closesAt ? `Bidding, ${span(j.terms.closesAt - now)} left` : j.bids.length ? 'Opening the bids' : 'Bidding is over'
    case 'working':
      return 'Being worked on'
    case 'delivered':
      return 'Delivered, to be approved'
    case 'disputed':
      return 'With the judge'
    case 'rematch':
      return 'Going to the next best bid'
    case 'paid':
      return 'Approved and paid'
    case 'no-winner':
      return 'No bid within the budget'
    case 'missed':
      return 'Deadline missed'
    case 'cancelled':
      return j.bids.length ? 'Called off' : 'Nobody bid'
    case 'refunded':
      return 'Refunded by the judge'
    case 'undecided':
      return 'Ended without a verdict'
  }
}

export function ago(unixSeconds: number, now = Date.now() / 1000): string {
  const s = Math.max(0, now - unixSeconds)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`
  return `${count(Math.floor(s / 86_400), 'day')} ago`
}

export const clock = (unixSeconds: number) => new Date(unixSeconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }).replace(' ', '\u00a0')
export const day = (unixSeconds: number) => new Date(unixSeconds * 1000).toLocaleDateString([], { day: 'numeric', month: 'short' })

export const sentence = (s: string) => {
  const t = s.charAt(0).toUpperCase() + s.slice(1)
  return /[.!?]$/.test(t) ? t : `${t}.`
}
