import type { Keypair } from '@stellar/stellar-sdk'
import { SponsoredCaller, type SentTx, type SignedCall } from '@market/core'

/** Talking to a market's operator over HTTP. Nothing here is needed to use the market: the operator only pays fees and takes x402. */

export class OperatorError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export const operatorUrl = (url: string) => url.replace(/\/+$/, '')

/** Read an answer, or throw what the operator says is wrong. */
export async function readAnswer(res: Response): Promise<Record<string, unknown>> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) throw new OperatorError(res.status, typeof data.error === 'string' ? data.error : `the operator answered with ${res.status}`)
  return data
}

/** Has the operator send an account's calls and pay the fees. The account signs each call, so the operator cannot change it. */
export function sponsoredBy(operator: string, key: Keypair, fetchImpl: typeof fetch = (...a) => fetch(...a)): SponsoredCaller {
  return new SponsoredCaller(key, async (call: SignedCall): Promise<SentTx> => {
    const res = await fetchImpl(`${operatorUrl(operator)}/calls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(call),
      signal: AbortSignal.timeout(120_000),
    })
    const { hash, returnValue, ledger } = await readAnswer(res)
    return { hash: String(hash), returnValue, ledger: typeof ledger === 'number' ? ledger : undefined }
  })
}
