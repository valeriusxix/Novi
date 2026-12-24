import type { Keypair, rpc } from '@stellar/stellar-sdk'
import { hasCounted, KeyCaller, refusal, serverUrl, SponsoredCaller, TxUnknownError, type Caller, type SentTx, type SignedCall } from '@market/core'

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

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Whether the network shows that a call has taken effect. An RPC may be a little behind, so it is asked a few times. */
async function shows(server: rpc.Server, call: SignedCall): Promise<boolean> {
  for (let tries = 1; ; tries++) {
    if (await hasCounted(server, call).catch(() => false)) return true
    if (tries >= 5) return false
    await pause(2000)
  }
}

/**
 * Has the operator send an account's calls and pay the fees. The account signs
 * each call, so the operator cannot change it.
 *
 * If the operator does not send it, the account does so itself, if it has the
 * money for that. It makes no difference why: that it has no room, is down, says
 * no, or says that it has sent a call that the network knows nothing of. None of
 * that must make a host miss its deadline, which costs it the deposit. It is the
 * same signed call then, and not another one, so if the operator sends it after
 * all only one of them counts.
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
    let sent: SentTx | undefined
    let failure: unknown
    try {
      sent = await ask(call)
      if (await shows(server, call)) return sent
      failure = new Error('the operator says that it has sent this, but the network does not show it. Look at the market before you do it again')
    } catch (e) {
      failure = e
    }
    return own.sendSigned(server, contractId, call).catch((e: unknown) => {
      // A signature counts once, so this one has been used.
      if (/Error\(Auth, ExistingValue\)/.test(String(e))) {
        if (sent) return sent
        throw new Error('the operator has sent this after all, although it did not say so. Look at the market before you do it again')
      }
      // What the market said, or that nobody knows yet, is worth more than what the operator said.
      throw refusal(e) || e instanceof TxUnknownError ? e : failure
    })
  })
}
