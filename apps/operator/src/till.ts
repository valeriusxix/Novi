import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types'
import { createEd25519Signer } from '@x402/stellar'
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator'
import { Address, Transaction } from '@stellar/stellar-sdk'
import { calls, simulateCall, stroopsToXlm, TESTNET, txOutcome, type Caller, type KeyCaller, type MarketContract } from '@market/core'
import type { Journal } from './journal.ts'
import { errText, RequestError, type Log } from './util.ts'

export const X402_NETWORK = 'stellar:testnet' as const
/** How long a payment can be used after it was signed, in seconds. */
const PAY_WITHIN = 120
/** The most the network may ask for sending one payment on, in stroops. */
const MAX_FEE = 5_000_000

export interface TillOptions {
  market: MarketContract
  /** The operator's account, which tells the market what a payment was for. */
  operator: Caller
  /** Sends the payments on and pays the network's fee for that. It must not be an account that anyone pays from. */
  sponsor: KeyCaller
  journal: Journal
  log?: Log
}

/**
 * Takes x402 payments (scheme "exact" on Stellar) for the market.
 *
 * A payment goes from the payer to the market contract itself. It never
 * belongs to the operator, who can only tell the contract what it was for, or
 * have it sent back. The library that checks and sends payments is x402's own.
 */
export class Till {
  private readonly scheme: ExactStellarScheme
  /** Told about a payment's transaction after it is signed and before it is sent. */
  private onSigned?: (tx: { hash: string; maxTime: number }) => void
  private readonly log: Log

  constructor(private readonly opts: TillOptions) {
    this.log = opts.log ?? console.log
    const signer = createEd25519Signer(opts.sponsor.key.secret(), X402_NETWORK)
    const noted: typeof signer = {
      ...signer,
      signTransaction: async (...args) => {
        const signed = await signer.signTransaction(...args)
        const tx = new Transaction(signed.signedTxXdr, TESTNET.passphrase)
        this.onSigned?.({ hash: Buffer.from(tx.hash()).toString('hex'), maxTime: Number(tx.timeBounds!.maxTime) })
        return signed
      },
    }
    this.scheme = new ExactStellarScheme([noted], { rpcConfig: { url: TESTNET.rpcUrl, horizonUrl: TESTNET.horizonUrl }, maxTransactionFeeStroops: MAX_FEE })
  }

  /** What to ask for when `amount` has to get into the market. */
  async price(amount: bigint): Promise<PaymentRequirements> {
    const { market } = this.opts
    const { token } = await market.config()
    return { scheme: 'exact', network: X402_NETWORK, asset: token, amount: String(amount), payTo: market.id, maxTimeoutSeconds: PAY_WITHIN, extra: { ...this.scheme.getExtra(X402_NETWORK) } }
  }

  /** Take a payment and put it to use. If that does not work out, the payer gets it back. */
  async take<T>(payment: PaymentPayload, price: PaymentRequirements, use: (paid: { payer: string; amount: bigint }) => Promise<T>): Promise<{ result: T; receipt: SettleResponse }> {
    const receipt = await this.collect(payment, price)
    const { transaction, payer } = receipt
    if (!payer) throw new Error('a payment came without its payer')
    const amount = BigInt(price.amount)
    try {
      const result = await use({ payer, amount })
      this.opts.journal.done(transaction)
      return { result, receipt }
    } catch (e) {
      const why = e instanceof RequestError ? e.message : 'something went wrong on our side'
      this.log(`payment ${transaction} could not be used: ${errText(e)}`)
      const back = await this.giveBack(payer, amount, transaction).then(
        (hash) => `Your payment was sent back (${hash}).`,
        (e2) => {
          this.log(`payment ${transaction} could not be sent back: ${errText(e2)}`)
          return 'Your payment will be sent back.'
        },
      )
      throw new RequestError(e instanceof RequestError ? e.status : 500, `${why}. ${back}`)
    }
  }

  /** Check a payment and send it on. */
  private collect(payment: PaymentPayload, price: PaymentRequirements): Promise<SettleResponse> {
    const { sponsor, journal, market } = this.opts
    // The library takes the account's next sequence number itself, so nothing else may do that meanwhile.
    return sponsor.inTurn(async () => {
      let sent: { hash: string; maxTime: number } | undefined
      const { payer } = await this.scheme.verify(payment, price)
      this.onSigned = (tx) => {
        sent = tx
        if (payer) journal.add({ payer, amount: price.amount, tx })
      }
      try {
        const receipt = await this.scheme.settle(payment, price)
        if (receipt.success) return receipt
        // The library stops waiting at some point. The payment may have arrived all the same.
        const outcome = sent && (await txOutcome(market.server, sent))
        if (sent && outcome === 'success') return { ...receipt, success: true, transaction: sent.hash, errorReason: undefined }
        if (sent && (outcome === 'failed' || outcome === 'expired')) journal.done(sent.hash)
        throw new RequestError(402, `the payment was not accepted: ${receipt.errorMessage ?? receipt.errorReason ?? 'unknown reason'}`)
      } finally {
        this.onSigned = undefined
      }
    })
  }

  private async giveBack(payer: string, amount: bigint, tx: string): Promise<string> {
    const { market, operator, journal } = this.opts
    const { hash } = await market.send(operator, calls.refundPaid(payer, amount))
    journal.done(tx)
    return hash
  }

  /**
   * Send back what was paid for something that was never done, because the
   * program stopped in between. To be called before any new payment is taken.
   */
  async recover(): Promise<void> {
    const { market, journal } = this.opts
    for (const { payer, amount, tx } of [...journal.all]) {
      let outcome = await txOutcome(market.server, tx)
      for (; outcome === 'pending'; outcome = await txOutcome(market.server, tx)) await new Promise((r) => setTimeout(r, 2000))
      if (outcome === 'success' && (await this.unclaimed()) >= BigInt(amount)) {
        await this.giveBack(payer, BigInt(amount), tx.hash)
        this.log(`sent ${stroopsToXlm(BigInt(amount))} XLM back that was paid for something not done (${tx.hash})`)
      } else journal.done(tx.hash)
    }
  }

  /** Money in the market that it has not been told the purpose of. */
  private async unclaimed(): Promise<bigint> {
    const { market } = this.opts
    const { token } = await market.config()
    const balance = await simulateCall(market.server, this.opts.sponsor.address, token, 'balance', [new Address(market.id).toScVal()])
    return BigInt(String(balance)) - (await market.held()).held
  }
}
