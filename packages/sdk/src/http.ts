import type { Keypair } from '@stellar/stellar-sdk'
import { KeyCaller, refusal, serverUrl, SponsoredCaller, TxUnknownError, type Caller, type SentTx, type SignedCall } from '@market/core'

/** Talking to a market's operator over HTTP. Nothing here is needed to use the market: the operator only pays fees and takes x402. */

export class OperatorError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** Read an answer, or throw what the operator says is wrong. */
export async function readAnswer(res: Response): Promise<Record<string, unknown>> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) throw new OperatorError(res.status, typeof data.error === 'string' ? data.error : `the operator answered with ${res.status}`)
  return data
}

/**
 * Has the operator send an account's calls and pay the fees. The account signs
 * each call, so the operator cannot change it.
 *
 * If the operator has no room for it, the account sends the call itself, if it
 * has the money for that. Somebody who keeps the operator busy must not be able
 * to make a host miss its deadline. It is the same signed call then, and not
 * another one, so if the operator sends it after all only one of them counts.
 */
export function sponsoredBy(operator: string, key: Keypair, fetchImpl: typeof fetch = (...a) => fetch(...a)): Caller {
  const url = serverUrl(operator)
  const own = new KeyCaller(key)
  const ask = async (call: SignedCall): Promise<SentTx> => {
    const res = await fetchImpl(`${url}/calls`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(call),
      signal: AbortSignal.timeout(120_000),
    })
    const { hash, returnValue, ledger } = await readAnswer(res)
    return { hash: String(hash), returnValue, ledger: typeof ledger === 'number' ? ledger : undefined }
  }
  return new SponsoredCaller(key, async (call, server, contractId) => {
    try {
      return await ask(call)
    } catch (full) {
      if (!(full instanceof OperatorError) || (full.status !== 429 && full.status !== 503)) throw full
      return own.sendSigned(server, contractId, call).catch((e: unknown) => {
        // A signature counts once, so this one has been used.
        if (/Error\(Auth, ExistingValue\)/.test(String(e))) throw new Error('the operator has sent this after all, although it said that it had no room. Look at the market before you do it again')
        // What the market said, or that nobody knows yet, is worth more than that there was no room.
        throw refusal(e) || e instanceof TxUnknownError ? e : full
      })
    }
  })
}
