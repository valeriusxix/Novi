import { createServer, type IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { checkHostUrl, hostFetch, isPublicAddress } from './hostFetch.ts'
import { ClientLimiter, clientAddress, TokenBucket } from './limits.ts'
import { listen } from './testkit.ts'

describe('review 4, findings 7 and 19: limits per client', () => {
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

describe('review 4, finding 18: a host cannot point the relay at the relay\'s own network', () => {
  it('tells public addresses from all others', () => {
    for (const a of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '[2606:4700:4700::1111]']) expect(isPublicAddress(a), a).toBe(true)
    const inside = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255']
    const inside6 = ['::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1']
    for (const a of [...inside, ...inside6, 'localhost', '']) expect(isPublicAddress(a), a).toBe(false)
  })

  it('refuses host URLs that are not plain public http(s) addresses', () => {
    const bad = ['file:///etc/passwd', 'http://127.0.0.1:80', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://169.254.169.254/latest', 'http://user:pw@8.8.8.8/', 'http://8.8.8.8/?x=1', 'http://8.8.8.8/#x', 'nonsense']
    for (const u of bad) expect(() => checkHostUrl(u), u).toThrow()
    expect(checkHostUrl('https://host.example.com/base//')).toBe('https://host.example.com/base')
    expect(checkHostUrl('http://8.8.8.8:8788')).toBe('http://8.8.8.8:8788')
  })

  it('allows private addresses only where the operator said so', () => {
    expect(checkHostUrl('http://127.0.0.1:8788/', true)).toBe('http://127.0.0.1:8788')
    expect(checkHostUrl('http://127.0.0.1:8788', ['http://127.0.0.1:8788'])).toBe('http://127.0.0.1:8788')
    expect(() => checkHostUrl('http://127.0.0.1:5432', ['http://127.0.0.1:8788'])).toThrow(/public address/)
  })

  it('checks the address again when it connects: a name may lead inside', async () => {
    const seen: string[] = []
    const url = await listen(createServer((req, res) => (seen.push(req.url!), res.end('{}'))))
    const byName = url.replace('127.0.0.1', 'localhost')
    const get = { method: 'GET', headers: {} }
    await expect(hostFetch()(byName, get)).rejects.toThrow(/public address/)
    await expect(hostFetch()(url, get)).rejects.toThrow(/public address/)
    expect(seen).toEqual([])
    expect(await (await hostFetch({ allowPrivate: true })(byName, get)).text()).toBe('{}')
    expect(await (await hostFetch({ allowPrivate: [url] })(url, get)).text()).toBe('{}')
  })

  it('does not follow a redirect, and cuts off an answer that does not end', async () => {
    const seen: string[] = []
    const url = await listen(
      createServer((req, res) => {
        seen.push(req.url!)
        if (req.url === '/away') return res.writeHead(302, { location: '/secret' }).end('{}')
        const more = () => {
          while (res.write('x'.repeat(16_384)) && !res.destroyed);
        }
        res.on('drain', more).on('error', () => undefined)
        more()
      }),
    )
    const fetch = hostFetch({ allowPrivate: true, maxBytes: 100_000 })
    expect(await fetch(`${url}/away`, { method: 'GET', headers: {} })).toMatchObject({ status: 302, ok: false })
    await expect(fetch(`${url}/endless`, { method: 'GET', headers: {} })).rejects.toThrow(/larger than 100000/)
    expect(seen).toEqual(['/away', '/endless'])
  })

  it('sends the body and gives up when told to', async () => {
    let got = ''
    const url = await listen(
      createServer(async (req, res) => {
        for await (const c of req) got += c
        if (req.url === '/echo') res.end(got) // anything else never answers
      }),
    )
    const fetch = hostFetch({ allowPrivate: true })
    const answer = await fetch(`${url}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"é":1}' })
    expect(await answer.text()).toBe('{"é":1}')
    await expect(fetch(`${url}/quiet`, { method: 'GET', headers: {}, signal: AbortSignal.timeout(50) })).rejects.toThrow()
  })
})
