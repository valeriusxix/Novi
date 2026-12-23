import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { ClientLimiter, clientAddress, TokenBucket } from './limits.ts'

describe('limits per client', () => {
  it('a bucket allows a burst and then its rate', () => {
    const b = new TokenBucket(2, 3, 0)
    expect([b.take(0), b.take(0), b.take(0), b.take(0)]).toEqual([true, true, true, false])
    expect(b.take(400)).toBe(false)
    expect(b.take(500)).toBe(true) // two a second
    expect(b.take(500)).toBe(false)
    expect([b.take(60_000), b.take(60_000), b.take(60_000), b.take(60_000)]).toEqual([true, true, true, false]) // never more than the burst
    expect(b.take(50_000)).toBe(false) // a clock set back does not break it
  })

  it('one client using up its allowance does not affect another, and memory stays bounded', () => {
    const l = new ClientLimiter(1, 2, 100)
    expect([l.take('a', 0), l.take('a', 0), l.take('a', 0), l.take('b', 0)]).toEqual([true, true, false, true])
    for (let i = 0; i < 1000; i++) l.take(`c${i}`, 0)
    expect(l.size).toBe(100)
  })

  const from = (remoteAddress: string | undefined, headers: IncomingMessage['headers'] = {}) => ({ socket: { remoteAddress }, headers }) as unknown as IncomingMessage

  it('knows one address however it is written, and counts an IPv6 network as one client', () => {
    expect(clientAddress(from('203.0.113.7'))).toBe('203.0.113.7')
    expect(clientAddress(from('::ffff:203.0.113.7'))).toBe('203.0.113.7')
    expect(clientAddress(from('2001:db8:1:2:aaaa::1'))).toBe(clientAddress(from('2001:0db8:0001:0002:bbbb:cccc:dddd:eeee')))
    expect(clientAddress(from('2001:db8:1:3::1'))).not.toBe(clientAddress(from('2001:db8:1:2::1')))
    expect(clientAddress(from('::1'))).toBe('0:0:0:0::/64')
    expect(clientAddress(from(undefined))).toBeUndefined()
  })

  it('behind a proxy it takes the address the proxy wrote, not one the client made up', () => {
    const proxied = (value: string) => clientAddress(from('10.0.0.1', { 'x-forwarded-for': value }), 'X-Forwarded-For')
    expect(proxied('1.2.3.4')).toBe('1.2.3.4')
    expect(proxied('9.9.9.9, 1.2.3.4')).toBe('1.2.3.4') // the first entry came with the request
    expect(proxied('not an address')).toBeUndefined()
    expect(clientAddress(from('10.0.0.1'), 'cf-connecting-ip')).toBeUndefined() // the header is missing: no limit, rather than one for everybody
  })
})
