import { lookup } from 'node:dns'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'

/**
 * How the relay talks to hosts. A host names its own URL, so without a guard
 * it could point the relay at the relay's own network: a cloud metadata
 * service, a database, another program on the same machine. Only public
 * addresses are connected to (unless the operator allows more), redirects are
 * not followed and long answers are cut off.
 */

export interface HostRequest {
  method: string
  headers: Record<string, string>
  body?: string
  signal?: AbortSignal
}

/** The part of a fetch `Response` the relay uses. */
export interface HostResponse {
  ok: boolean
  status: number
  text(): Promise<string>
}

export type HostFetch = (url: string, init: HostRequest) => Promise<HostResponse>

/** Largest answer the relay reads from a host. Outputs of the built-in jobs are a few KiB. */
export const MAX_HOST_ANSWER_BYTES = 1024 * 1024

const special4 = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], // this network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier NAT, also used inside clouds
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, including cloud metadata services
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relays
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const) {
  special4.addSubnet(net, bits, 'ipv4')
}

// All public IPv6 is inside 2000::/3. The blocks below are in it but are not ordinary
// addresses: some of them wrap an IPv4 address, which could be a private one.
const global6 = new BlockList()
global6.addSubnet('2000::', 3, 'ipv6')
const special6 = new BlockList()
special6.addSubnet('2001::', 23, 'ipv6') // protocol assignments, including Teredo
special6.addSubnet('2001:db8::', 32, 'ipv6') // documentation
special6.addSubnet('2002::', 16, 'ipv6') // 6to4
special6.addSubnet('3fff::', 20, 'ipv6') // documentation

/** True for an address on the public internet. */
export function isPublicAddress(address: string): boolean {
  const a = address.replace(/^\[|\]$/g, '')
  if (isIP(a) === 4) return !special4.check(a, 'ipv4')
  if (isIP(a) === 6) return global6.check(a, 'ipv6') && !special6.check(a, 'ipv6')
  return false
}

/**
 * Checks the addresses a name resolves to at the moment of connecting, and
 * connects only to the ones that passed. Checking the name beforehand would
 * not do: it could resolve to something else a moment later.
 */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0)
    const allowed = addresses.filter((a) => isPublicAddress(a.address))
    if (allowed.length === 0) return callback(new Error('the host name does not lead to a public address'), '', 0)
    if (options.all) return callback(null, allowed)
    callback(null, allowed[0].address, allowed[0].family)
  })
}

/** Which private addresses hosts may have: none, any (a relay on your own machine), or these origins only. */
export type PrivateHosts = boolean | readonly string[]

const mayBePrivate = (url: URL, allow: PrivateHosts) => (typeof allow === 'boolean' ? allow : allow.includes(url.origin))

/**
 * Check the URL a host announces and return it in a fixed form (no trailing
 * slash, query or credentials). Throws an Error saying what is wrong with it.
 * A name's addresses are checked later, on every connection.
 */
export function checkHostUrl(text: string, allow: PrivateHosts = false): string {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new Error('url must be http(s)')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('url must be http(s)')
  if (url.username || url.password || url.search || url.hash) throw new Error('url must not have credentials, a query or a fragment')
  const address = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(address) && !isPublicAddress(address) && !mayBePrivate(url, allow)) throw new Error('url must lead to a public address')
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/** A `fetch` for calls to hosts, with the guards described above. */
export function hostFetch(opts: { allowPrivate?: PrivateHosts; maxBytes?: number } = {}): HostFetch {
  const allow = opts.allowPrivate ?? false
  const maxBytes = opts.maxBytes ?? MAX_HOST_ANSWER_BYTES
  return async (target, init) => {
    const url = new URL(target)
    const guarded = !mayBePrivate(url, allow)
    const address = url.hostname.replace(/^\[|\]$/g, '')
    if (guarded && isIP(address) && !isPublicAddress(address)) throw new Error('the host does not have a public address')
    const options: RequestOptions = {
      method: init.method,
      headers: init.body === undefined ? init.headers : { ...init.headers, 'content-length': String(Buffer.byteLength(init.body)) },
      signal: init.signal,
      ...(guarded ? { lookup: publicLookup } : {}),
    }
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise<HostResponse>((resolve, reject) => {
      const req = send(url, options, (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBytes) return void req.destroy(new Error(`the host's answer is larger than ${maxBytes} bytes`))
          chunks.push(chunk)
        })
        res.on('end', () => {
          const status = res.statusCode ?? 0
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ ok: status >= 200 && status < 300, status, text: async () => text })
        })
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end(init.body)
    })
  }
}
