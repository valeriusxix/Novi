import { x402Client, x402HTTPClient } from '@x402/core/client'
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types'
import { createEd25519Signer } from '@x402/stellar'
import { ExactStellarScheme } from '@x402/stellar/exact/client'
import type { Keypair } from '@stellar/stellar-sdk'
import { calls, signCallUntried, TESTNET, type Job, type Offer } from '@market/core'
import type { MarketClient, PostedJob, Posting } from './client.ts'
import type { HostClient } from './host.ts'
import { operatorUrl, readAnswer } from './http.ts'

/**
 * Posting and bidding over x402: one HTTP request, whose payment is the money
 * that has to be locked. The payment goes to the market contract itself, never
 * to the operator, so what the operator can do with it is say which job or
 * deposit it was for.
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
  /** Where to look up how long ledgers take. Default: the public testnet Horizon. */
  horizonUrl?: string
}

/** Send a request, and pay what it asks for if that is what is expected. */
async function paid(url: string, body: unknown, payer: Keypair, expected: { payTo: string; asset: string; most: bigint }, opts: X402Options): Promise<{ data: Record<string, unknown>; payment?: Payment }> {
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
  const scheme = new ExactStellarScheme(createEd25519Signer(payer.secret(), X402_NETWORK), { url: TESTNET.rpcUrl, horizonUrl: opts.horizonUrl })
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

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

/** Put up a job in one paid request. */
export async function postOverX402(client: MarketClient, p: Posting, opts: X402Options): Promise<PostedJob & { payment?: Payment }> {
  const { terms, budgetBox, sealedJob, full } = await client.prepare(p, PAID_DELAY)
  const { token } = await client.market.config()
  const body = {
    client: client.key.publicKey(),
    terms: { ...terms, details: hex(terms.details), replyKey: hex(terms.replyKey), budget: hex(terms.budget), lock: String(terms.lock) },
    budgetBox: hex(budgetBox),
    sealedJob: hex(sealedJob),
  }
  const { data, payment } = await paid(`${operatorUrl(opts.operator)}/x402/jobs`, body, client.key, { payTo: client.market.id, asset: token, most: terms.lock }, opts)
  return { id: Number(data.job), hash: String(data.hash), full, payment }
}

/** Bid for a job in one paid request. What it pays is the deposit, or the part of it that the host's balance does not cover. */
export async function bidOverX402(host: HostClient, job: Job, offer: Offer, opts: X402Options & { standby?: boolean }): Promise<{ hash: string; payment?: Payment }> {
  const { token } = await host.market.config()
  const { fn, args } = calls.bid(job.id, await host.id(), await host.seal(job, offer), opts.standby ?? true)
  const body = await signCallUntried(host.market.server, host.key, host.market.id, fn, args)
  const { data, payment } = await paid(`${operatorUrl(opts.operator)}/x402/jobs/${job.id}/bids`, body, host.key, { payTo: host.market.id, asset: token, most: job.deposit }, opts)
  return { hash: String(data.hash), payment }
}
