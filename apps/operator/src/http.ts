import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http'
import type { PaymentPayload, PaymentRequired } from '@x402/core/types'
import { BodyTooLargeError, readBody, refuseAndClose, safeHandler, withRequestLimits } from '@market/core'
import { readCall, requestId, type Desk, type PaidAnswer } from './desk.ts'
import { ClientLimiter, clientAddress } from './limits.ts'
import { RequestError, type Log } from './util.ts'

export interface OperatorHttpOptions {
  desk: Pick<Desk, 'call' | 'post' | 'bid'>
  /** Answers `GET /info`. */
  info: () => Record<string, unknown>
  /** Let browsers on other origins call this server (the site does). */
  cors?: boolean
  /** Behind a proxy: the header in which it puts the client's address (see `clientAddress`). */
  clientIpHeader?: string
  /** Requests a second one client may send, with bursts of twice that. Default 20. */
  requestsPerSecond?: number
  /** Calls a minute whose fee is paid for one client. Default 30. */
  callsPerMinute?: number
  log?: Log
}

const PAYMENT = 'payment-signature'

/**
 * The operator's front door. Nobody needs it: everything can be done with the
 * contract alone, by whoever pays their own fees. It is for agents that pay
 * over x402, and for accounts that hold nothing but what they came to spend.
 */
export function operatorHttp(opts: OperatorHttpOptions): Server {
  const { desk } = opts
  const log = opts.log ?? ((m: string) => console.error(m))
  const perSecond = opts.requestsPerSecond ?? 20
  const requests = new ClientLimiter(perSecond, 2 * perSecond)
  const perMinute = opts.callsPerMinute ?? 30
  const paidFor = new ClientLimiter(perMinute / 60, perMinute)
  let warned = false

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (opts.cors) {
      res.setHeader('access-control-allow-origin', '*')
      res.setHeader('access-control-allow-headers', `content-type, ${PAYMENT}`)
      res.setHeader('access-control-expose-headers', 'payment-required, payment-response')
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
      res.setHeader('access-control-max-age', '600')
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        return void res.end()
      }
    }
    // Answers can hold what others wrote: never to be taken for a web page, or kept by a cache.
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('cache-control', 'no-store')
    const path = (req.url ?? '/').split('?')[0]
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
    }
    if (req.method === 'GET' && (path === '/' || path === '/health')) return send(200, { ok: true })

    const known = clientAddress(req, opts.clientIpHeader)
    if (known === undefined && !warned) {
      warned = true
      log(`requests arrive without a usable ${opts.clientIpHeader} header, so all of those share one client's allowance`)
    }
    const client = known ?? 'nobody knows'
    if (!requests.take(client)) return refuseAndClose(res, 429, 'too many requests, slow down')
    if (req.method === 'GET' && path === '/info') return send(200, opts.info())

    const bids = /^\/x402\/jobs\/(\d{1,9})\/bids$/.exec(path)
    if (req.method !== 'POST' || !(bids || path === '/calls' || path === '/x402/jobs')) return refuseAndClose(res, 404, 'not found')
    if (!paidFor.take(client)) return refuseAndClose(res, 429, 'too many calls in a minute, try again soon')
    let body: string
    try {
      body = await readBody(req)
    } catch (e) {
      return refuseAndClose(res, e instanceof BodyTooLargeError ? 413 : 400, e instanceof BodyTooLargeError ? e.message : 'could not read the body')
    }
    try {
      const call = readCall(parseBody(body))
      if (path === '/calls') return send(200, await desk.call(call))
      const header = req.headers[PAYMENT]
      const payment = typeof header === 'string' ? { payload: parsePayment(header), id: requestId(path, body, header) } : undefined
      answer(path, res, send, await (bids ? desk.bid(Number(bids[1]), call, payment) : desk.post(call, payment)))
    } catch (e) {
      if (!(e instanceof RequestError)) throw e // ours: logged, and answered with a plain 500
      send(e.status, { error: e.message })
    }
  }

  return withRequestLimits(createServer(safeHandler(handle, (e) => log(`request failed: ${e instanceof Error ? (e.stack ?? e.message) : e}`))))
}

function answer(path: string, res: ServerResponse, send: (code: number, data: unknown) => void, given: PaidAnswer): void {
  if ('price' in given) {
    const required: PaymentRequired = {
      x402Version: 2,
      error: 'this request comes with a payment',
      resource: { url: path, description: given.about, mimeType: 'application/json' },
      accepts: [given.price],
    }
    res.setHeader('payment-required', encodePaymentRequiredHeader(required))
    return send(402, required)
  }
  if (given.receipt) res.setHeader('payment-response', encodePaymentResponseHeader(given.receipt))
  send(200, given.body)
}

function parseBody(body: string): Record<string, unknown> {
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    data = undefined
  }
  if (!data || typeof data !== 'object') throw new RequestError(400, 'the body must be a JSON object')
  return data as Record<string, unknown>
}

function parsePayment(header: string): PaymentPayload {
  try {
    const payload = decodePaymentSignatureHeader(header)
    if (payload.accepted && typeof payload.payload === 'object') return payload
  } catch {
    // not one at all
  }
  throw new RequestError(400, 'the payment could not be read')
}
