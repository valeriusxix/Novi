import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  AUTH_HEADER,
  BodyTooLargeError,
  clockProblem,
  jobHash,
  parseAuthHeader,
  readBody,
  refuseAndClose,
  ReplayGuard,
  safeHandler,
  verifyRequest,
  withRequestLimits,
} from '../../../packages/core/src/index.ts'
import type { JobSpec } from '../../../packages/core/src/index.ts'
import type { Bidder } from './bidder.ts'
import { HostError, type Host, type HostJob } from './host.ts'

/** HTTP front for a Host. Only requests the relay signed for this host are served (plus GET /info). */
export function hostHttp(host: Host, relayKey: string, bidder: Pick<Bidder, 'hint' | 'claim' | 'ranFor'>): Server {
  const replay = new ReplayGuard()
  const self = host.key.publicKey()

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0]
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.method === 'GET' && path === '/info') {
      return send(200, { hostKey: self, kinds: host.kinds, graceMs: host.graceMs })
    }
    // Turn away anything not claiming to come from the relay before reading the body.
    const header = req.headers[AUTH_HEADER] as string | undefined
    const claimed = parseAuthHeader(header)
    if (!claimed || claimed.pub !== relayKey) return refuseAndClose(res, 401, 'requests must be signed by the relay')
    const late = clockProblem(claimed.ms)
    if (late) return refuseAndClose(res, 401, late)
    let body: string
    try {
      body = await readBody(req)
    } catch (e) {
      // Too large, or the client hung up halfway: answer (if anyone is left) and drop the connection.
      if (e instanceof BodyTooLargeError) return refuseAndClose(res, 413, e.message)
      return refuseAndClose(res, 400, 'could not read the body')
    }
    if (verifyRequest(header, self, req.method ?? '', path, body, { replay }) !== relayKey) {
      return send(401, { error: 'requests must be signed by the relay for this host' })
    }
    try {
      send(200, await route(req.method ?? '', path, body))
    } catch (e) {
      if (!(e instanceof HostError)) throw e // ours: logged, and answered with a plain 500
      send(e.status, { error: e.message })
    }
  }

  async function route(method: string, path: string, body: string): Promise<unknown> {
    const data = parseBody(body)
    if (method === 'POST' && path === '/auctions') {
      bidder.hint(Number(data.auction))
      return { ok: true }
    }
    if (method === 'POST' && path === '/jobs') {
      const spec = data.spec as JobSpec // checked by `start`
      const hash = jobHash(spec, String(data.salt))
      const auction = Number(data.auction)
      await bidder.claim(auction, hash)
      const ended = (job: HostJob) => job.state !== 'failed' && void bidder.ranFor(auction, job.paidSeconds)
      return host.view(host.start(String(data.jobId), spec, hash, Number(data.paidSeconds), ended))
    }
    const m = path.match(/^\/jobs\/([\w-]+)(\/pay)?$/)
    if (m && method === 'POST' && m[2]) return host.view(host.pay(m[1], Number(data.paidSeconds)))
    if (m && method === 'GET' && !m[2]) return host.view(host.get(m[1]))
    throw new HostError(405, 'no such request') // not a 404: that would mean the host has lost the job
  }

  return withRequestLimits(createServer(safeHandler(handle)))
}

function parseBody(body: string): Record<string, unknown> {
  let data: unknown
  try {
    data = body ? JSON.parse(body) : {}
  } catch {
    data = undefined
  }
  if (!data || typeof data !== 'object') throw new HostError(400, 'body must be a JSON object')
  return data as Record<string, unknown>
}
