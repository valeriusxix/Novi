import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'

/** Allows `rate` a second on average and up to `burst` at once. */
export class TokenBucket {
  private tokens: number

  constructor(
    private readonly rate: number,
    private readonly burst: number,
    private at = Date.now(),
  ) {
    this.tokens = burst
  }

  /** Whether `take` would succeed right now. */
  has(now = Date.now()): boolean {
    this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, now - this.at) / 1000) * this.rate)
    this.at = now
    return this.tokens >= 1
  }

  take(now = Date.now()): boolean {
    if (!this.has(now)) return false
    this.tokens -= 1
    return true
  }
}

/**
 * One bucket per client, so one busy client uses up its own allowance and not
 * everyone's. Keeps the `maxClients` seen most recently.
 */
export class ClientLimiter {
  private buckets = new Map<string, TokenBucket>()

  constructor(
    private readonly rate: number,
    private readonly burst: number,
    private readonly maxClients = 10_000,
  ) {}

  take(client: string, now = Date.now()): boolean {
    const bucket = this.buckets.get(client) ?? new TokenBucket(this.rate, this.burst, now)
    // Deleting and setting again moves the client to the end, so the first entry is always the one idle longest.
    this.buckets.delete(client)
    if (this.buckets.size >= this.maxClients) this.buckets.delete(this.buckets.keys().next().value!)
    this.buckets.set(client, bucket)
    return bucket.take(now)
  }

  get size(): number {
    return this.buckets.size
  }
}

/** One name for an address however it is written. An IPv6 client usually holds a whole /64, so that counts as one. */
function addressKey(address: string): string | undefined {
  const a = address.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')
  if (isIP(a) === 4) return a
  if (isIP(a) !== 6) return undefined
  const [head, tail] = a.split('%')[0].split('::').map((half) => (half ? half.split(':') : []))
  const groups = tail === undefined ? head : [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')}::/64`
}

/**
 * Who a request comes from, for rate limits.
 *
 * Behind a proxy every connection comes from the proxy, so name the header in
 * which it puts the client's address. It must be one the proxy sets itself: a
 * client can send any header it likes. In a list (x-forwarded-for) only the
 * last entry was written by the nearest proxy, so that one is used.
 *
 * Returns undefined if the header is missing or is not an address. Everyone who
 * comes like that then has to share one allowance. It is better that they can
 * lock each other out than that a wrong setting lifts the limits for all.
 */
export function clientAddress(req: IncomingMessage, header?: string): string | undefined {
  if (!header) return addressKey(req.socket.remoteAddress ?? '')
  const value = req.headers[header.toLowerCase()]
  const text = Array.isArray(value) ? value.join(',') : (value ?? '')
  return addressKey(text.split(',').at(-1) ?? '')
}
