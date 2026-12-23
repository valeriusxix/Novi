import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { createEd25519Signer } from '@x402/stellar'
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator'
import { Transaction, type Keypair } from '@stellar/stellar-sdk'
import { TESTNET, type MarketContract } from '@market/core'
import { MAX_FEE } from './sponsor.ts'
import { RequestError } from './util.ts'

export const X402_NETWORK = 'stellar:testnet' as const
/** How long a payment can be used after it was signed, in seconds. */
const PAY_WITHIN = 120

/**
 * Checks x402 payments (scheme "exact" on Stellar) for the market.
 *
 * Such a payment is the payer's signature under a transfer to the market
 * contract. It is not sent by itself: the signature goes into the same
 * transaction as the call that it pays for, and the contract makes the transfer
 * as a part of that call. So no payment can arrive without being put to use,
 * and there is nothing to keep track of or to send back.
 *
 * What a payment has to look like is checked by x402's own library.
 */
export class Till {
  private readonly scheme: ExactStellarScheme

  /** `sponsors`: the accounts that pay the fees. No payment may come from one of them. */
  constructor(
    private readonly market: MarketContract,
    sponsors: Keypair[],
  ) {
    const signers = sponsors.map((k) => createEd25519Signer(k.secret(), X402_NETWORK))
    this.scheme = new ExactStellarScheme(signers, { rpcConfig: { url: TESTNET.rpcUrl, horizonUrl: TESTNET.horizonUrl }, maxTransactionFeeStroops: MAX_FEE })
  }

  /** What to ask for when `amount` has to get into the market. */
  async price(amount: bigint): Promise<PaymentRequirements> {
    const { token } = await this.market.config()
    return { scheme: 'exact', network: X402_NETWORK, asset: token, amount: String(amount), payTo: this.market.id, maxTimeoutSeconds: PAY_WITHIN, extra: { ...this.scheme.getExtra(X402_NETWORK) } }
  }

  /** The signature under the transfer (a SorobanAuthorizationEntry, base64), if the payment is what was asked for and comes from `payer`. */
  async signature(payment: PaymentPayload, price: PaymentRequirements, payer: string): Promise<string> {
    const said = await this.scheme.verify(payment, price)
    if (!said.isValid) throw new RequestError(402, `the payment was not accepted: ${said.invalidMessage ?? said.invalidReason ?? 'unknown reason'}`)
    if (said.payer !== payer) throw new RequestError(402, 'the payment has to come from the account that signed the call')
    const [op] = new Transaction((payment.payload as { transaction: string }).transaction, TESTNET.passphrase).operations
    const auth = op.type === 'invokeHostFunction' ? (op.auth ?? []) : []
    if (auth.length !== 1) throw new RequestError(402, 'the payment was not accepted: it has to hold one signature')
    return auth[0].toXdr('base64')
  }
}
