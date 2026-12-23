import { x402Client, x402HTTPClient } from '@x402/core/client'
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types'
import { createEd25519Signer } from '@x402/stellar'
import { ExactStellarScheme } from '@x402/stellar/exact/client'
import type { Keypair } from '@stellar/stellar-sdk'
import { calls, readFrom, serverUrl, signCallUntried, signsTransfer, TESTNET, type Job, type Offer } from '@market/core'
import type { MarketClient, PostedJob, Posting } from './client.ts'
import type { HostClient } from './host.ts'
import { readAnswer, sponsoredBy } from './http.ts'

/**
 * Posting and bidding over x402: one HTTP request, whose payment is the money
 * that has to be locked. It goes to the market contract itself, never to the
 * operator.
 *
 * The request holds two signatures of the account: one under the call to the
 * market, and one under the payment. The operator sends both in one transaction,
 * so the job is there and paid for, or nothing has happened. It can change
 * neither the call nor the amount.
 *
 * An agent needs no XLM for fees for this, and nothing but an x402 wallet to pay.
 */
export const X402_NETWORK = 'stellar:testnet' as const

/** Seconds a paid request can take before its job is on chain. They come on top of the time for bidding. */
const PAID_DELAY = 30

export interface Payment {
  /** The transaction that paid. */
  transaction: string
  amount: bigint
}

export interface X402Options {
  operator: string
  fetch?: typeof fetch
}

/** Send a request, and pay what it asks for if that is what is expected. */
async function paid(path: string, body: unknown, payer: Keypair, expected: { payTo: string; asset: string; most: bigint }, opts: X402Options): Promise<{ data: Record<string, unknown>; payment?: Payment }> {
  const url = serverUrl(opts.operator) + path
  const send = (headers: Record<string, string> = {}) =>
    (opts.fetch ?? fetch)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180_000),
    })
  const first = await send()
  if (first.status !== 402) return { data: await readAnswer(first) }

  // The market's terms are known beforehand, so anything else is refused, whatever the operator asks for.
  const asIs = (r: PaymentRequirements) => r.network === X402_NETWORK && r.payTo === expected.payTo && r.asset === expected.asset && BigInt(r.amount) <= expected.most
  const signer = createEd25519Signer(payer.secret(), X402_NETWORK)
  // The library signs what the RPC hands it, so look at that first: it could be a payment to somebody else.
  const careful: typeof signer = {
    ...signer,
    signAuthEntry: async (preimage, about) => {
      if (!signsTransfer(preimage, { from: payer.publicKey(), to: expected.payTo, most: expected.most })) throw new Error('the RPC asks for a signature under another payment, so nothing was signed')
      return signer.signAuthEntry(preimage, about)
    },
  }
  const scheme = new ExactStellarScheme(careful, { url: TESTNET.rpcUrl, horizonUrl: TESTNET.horizonUrl })
  const wallet = new x402Client().register(X402_NETWORK, scheme)
  wallet.setSpendControls({ allowedAssets: [{ network: X402_NETWORK, asset: expected.asset, maxAmountPerPayment: String(expected.most) }] })
  const client = new x402HTTPClient(wallet)
  const required: PaymentRequired = client.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json().catch(() => undefined))
  const accepts = required.accepts.filter(asIs)
  if (accepts.length === 0) throw new Error('the operator asks for another payment than the market does, so nothing was paid')
  const payload = await client.createPaymentPayload({ ...required, accepts })
  const second = await send(client.encodePaymentSignatureHeader(payload))
  const data = await readAnswer(second)
  const { transaction } = client.getPaymentSettleResponse((name) => second.headers.get(name))
  return { data, payment: { transaction, amount: BigInt(accepts[0].amount) } }
}

/** Put up a job in one paid request. */
export async function postOverX402(client: MarketClient, p: Posting, opts: X402Options): Promise<PostedJob & { payment?: Payment }> {
  const ready = await client.prepare(p, PAID_DELAY)
  const { market, key } = client
  const { token } = await market.config()
  const body = await signCallUntried(market.server, key, market.id, calls.postPaid(key.publicKey(), ready.terms, ready.budgetBox, ready.sealedJob))
  let payment: Payment | undefined
  // What the operator answers is not taken for granted: the market is asked which job it is, also if there is no answer.
  const posted = await client.follow(ready, async () => {
    const { data, ...rest } = await paid('/x402/jobs', body, key, { payTo: market.id, asset: token, most: ready.terms.lock }, opts)
    readFrom(market.server, data.ledger)
    payment = rest.payment
    return { hash: typeof data.hash === 'string' ? data.hash : undefined }
  })
  return { ...posted, payment }
}

/** Bid for a job in one request, with a payment if the host's balance in the market does not cover the deposit. */
export async function bidOverX402(host: HostClient, job: Job, offer: Offer, opts: X402Options & { standby?: boolean }): Promise<{ hash: string; payment?: Payment }> {
  const { market, key } = host
  const [{ token }, me, sealed] = [await market.config(), await host.me(), await host.seal(job, offer)]
  const missing = job.deposit - (me?.balance ?? 0n)
  if (missing <= 0n) return sponsoredBy(opts.operator, key, opts.fetch).call(market.server, market.id, calls.bid(job, await host.id(), sealed, opts.standby ?? true))
  const body = await signCallUntried(market.server, key, market.id, calls.bidPaid(job.id, await host.id(), sealed, opts.standby ?? true, missing))
  const { data, payment } = await paid(`/x402/jobs/${job.id}/bids`, body, key, { payTo: market.id, asset: token, most: missing }, opts)
  readFrom(market.server, data.ledger)
  return { hash: String(data.hash), payment }
}
