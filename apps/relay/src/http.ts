import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  AUTH_HEADER,
  BodyTooLargeError,
  clockProblem,
  parseAuthHeader,
  parseVoucher,
  readBody,
  refuseAndClose,
  ReplayGuard,
  safeHandler,
  verifyRequest,
  withRequestLimits,
  type JobSpec,
} from '../../../packages/core/src/index.ts'
import { ClientLimiter, clientAddress } from './limits.ts'
import { Relay, RelayError } from './relay.ts'

const CHANNEL = 'C[A-Z2-7]{55}'

export interface RelayHttpOptions {
  /** Let browsers on other origins call the relay (the dashboard's Rent page does). */
  cors?: boolean
  /** Behind a proxy: the header in which it puts the client's address (see `clientAddress`). */
  clientIpHeader?: string
  /** Requests a second one client may send, with bursts of twice that. Default 100. */
  requestsPerSecond?: number
  log?: (msg: string) => void
}

/** HTTP front for the relay. Channel requests must be signed by the channel's commitment key, for this relay. */
export function relayHttp(relay: Relay, extraInfo: Record<string, unknown> = {}, opts: RelayHttpOptions = {}): Server {
  const replay = new ReplayGuard()
  const self = relay.key.publicKey()
  const log = opts.log ?? ((m: string) => console.error(m))
  const perSecond = opts.requestsPerSecond ?? 100
  const requests = new ClientLimiter(perSecond, 2 * perSecond)
  let warned = false

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Browsers (the dashboard's Rent page) call the relay from another origin. Every request
    // that touches a channel is signed, so any origin may call it.
    if (opts.cors) {
      res.setHeader('access-control-allow-origin', '*')
      res.setHeader('access-control-allow-headers', `content-type, ${AUTH_HEADER}`)
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
      res.setHeader('access-control-max-age', '600')
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        return void res.end()
      }
    }
    // Answers hold what hosts and agents wrote: never to be taken for a web page, or kept by a cache.
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('cache-control', 'no-store')
    const method = req.method ?? 'GET'
    const path = (req.url ?? '/').split('?')[0]
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
    }
    if (method === 'GET' && (path === '/' || path === '/health')) return send(200, { ok: true })

    const client = clientAddress(req, opts.clientIpHeader)
    if (client === undefined && !warned) {
      warned = true
      log(`requests arrive without a usable ${opts.clientIpHeader} header, so there are no limits per client`)
    }
    if (client !== undefined && !requests.take(client)) return refuseAndClose(res, 429, 'too many requests, slow down')
    if (method === 'GET' && path === '/info') return send(200, { ...relay.info(), ...extraInfo })

    // Everything else must be signed: turn away requests without a usable header before reading the body.
    const header = req.headers[AUTH_HEADER] as string | undefined
    const claimed = parseAuthHeader(header)
    if (!claimed) return refuseAndClose(res, 401, 'request must be signed')
    const late = clockProblem(claimed.ms)
    if (late) return refuseAndClose(res, 401, late)
    let body: string
    try {
      body = await readBody(req)
    } catch (e) {
      if (e instanceof BodyTooLargeError) return refuseAndClose(res, 413, e.message)
      return refuseAndClose(res, 400, 'could not read the body')
    }
    try {
      send(200, await route({ header, claimed, client, method, path, body }))
    } catch (e) {
      if (!(e instanceof RelayError)) throw e // ours: logged, and answered with a plain 500
      send(e.status, { error: e.message })
    }
  }

  interface SignedCall {
    header: string | undefined
    claimed: { pub: string; nonce: string }
    client: string | undefined
    method: string
    path: string
    body: string
  }

  async function route({ header, claimed, client, method, path, body }: SignedCall): Promise<unknown> {
    const signer = verifyRequest(header, self, method, path, body)
    if (!signer) throw new RelayError(401, 'the request signature does not check out')
    // Each signed request counts once. Remembering it comes after the check that the signer may
    // act here at all, or anyone with a made-up key could fill the relay's memory.
    const once = () => {
      if (!replay.accept(claimed.pub, claimed.nonce)) throw new RelayError(401, 'this signed request was used before')
    }
    const data = parseBody(body)
    let m: RegExpMatchArray | null
    if (method === 'POST' && path === '/hosts/announce') {
      await relay.listedHost(signer)
      once()
      return { hostId: (await relay.announce(signer, String(data.url))).id }
    }
    if (method === 'POST' && path === '/jobs') {
      const channel = String(data.channel)
      await relay.authorize(channel, signer, client)
      once()
      return relay.createJob(channel, signer, data.spec as JobSpec, client) // checked there
    }
    if ((m = path.match(/^\/jobs\/([\w-]+)(\/pay)?$/)) && method === (m[2] ? 'POST' : 'GET')) {
      const [, jobId, pays] = m
      await relay.authorizeJob(jobId, signer)
      once()
      if (!pays) return relay.poll(jobId, signer)
      const { amount, sig } = voucherIn(data)
      return relay.pay(jobId, signer, amount, sig)
    }
    if ((m = path.match(new RegExp(`^/channels/(${CHANNEL})(/receipts|/restore|/close)?$`))) && method === (m[2] === '/restore' || m[2] === '/close' ? 'POST' : 'GET')) {
      const [, channel, action] = m
      const st = await relay.authorize(channel, signer, client)
      once()
      if (action === '/receipts') return relay.receipts(st)
      if (action === '/restore') return relay.restore(channel, signer, { have: data.have, receipts: data.receipts, ...voucherIn(data) })
      if (action === '/close') {
        const voucher = data.amount === undefined && data.sig === undefined ? undefined : voucherIn(data)
        return relay.close(channel, signer, { voucher, receipts: countIn(data.receipts) })
      }
      return relay.summary(st)
    }
    throw new RelayError(404, 'not found')
  }

  return withRequestLimits(createServer(safeHandler(handle, (e) => log(`request failed: ${e instanceof Error ? (e.stack ?? e.message) : e}`))))
}

function parseBody(body: string): Record<string, unknown> {
  let data: unknown
  try {
    data = body ? JSON.parse(body) : {}
  } catch {
    data = undefined
  }
  if (!data || typeof data !== 'object') throw new RelayError(400, 'body must be a JSON object')
  return data as Record<string, unknown>
}

function countIn(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new RelayError(400, 'receipts must be how many there are')
  return value as number
}

function voucherIn(data: Record<string, unknown>): { amount: bigint; sig: Buffer } {
  const voucher = parseVoucher(data)
  if (!voucher) throw new RelayError(400, 'amount must be stroops as a decimal string, and sig a base64 ed25519 signature')
  return voucher
}
