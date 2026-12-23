import type { IncomingMessage, Server, ServerResponse } from 'node:http'

/** Largest request body the operator accepts. A sealed job is at most 8 KiB, and twice that in hex. */
export const MAX_BODY_BYTES = 64 * 1024

export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`request body is larger than ${limit} bytes`)
  }
}

/**
 * Read a request body, giving up as soon as it passes `limit` bytes so a
 * large upload cannot fill memory.
 */
export async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLargeError(limit)
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    const chunk = c as Buffer
    size += chunk.length
    if (size > limit) throw new BodyTooLargeError(limit)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Answer and drop the connection, so the rest of an unread body is never taken in. */
export function refuseAndClose(res: ServerResponse, code: number, error: string): void {
  if (res.destroyed || res.writableEnded || !res.socket || res.socket.destroyed) {
    res.destroy() // the client is gone: nothing to answer
    return
  }
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(code, { 'content-type': 'application/json', connection: 'close' })
  res.end(JSON.stringify({ error }), () => res.socket?.destroy())
}

/**
 * Wrap an async request handler so nothing it throws becomes an unhandled
 * rejection (which would end the whole process): any error is answered with
 * a plain 500, or the connection is dropped if an answer has already started.
 * The details go to `onError`, not to the caller: they can hold internal
 * addresses, RPC urls or file paths.
 */
export function safeHandler(
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  onError: (e: unknown) => void = (e) => console.error('request failed:', e),
) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    req.on('error', () => undefined) // an aborted upload is handled where the body is read
    handle(req, res).catch((e: unknown) => {
      onError(e)
      try {
        refuseAndClose(res, 500, 'internal error')
      } catch {
        res.destroy()
      }
    })
  }
}

/** Give up on clients that take too long to send a request (bodies here are small), so they cannot hold connections open. */
export function withRequestLimits<T extends Server>(server: T): T {
  server.headersTimeout = 15_000
  server.requestTimeout = 30_000
  return server
}
