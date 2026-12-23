import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types'
import { createEd25519Signer } from '@x402/stellar'
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator'
import { Transaction } from '@stellar/stellar-sdk'
import { calls, stroopsToXlm, TESTNET, txOutcome, TxUnknownError, type Call, type Caller, type KeyCaller, type MarketContract, type SentTx, type TxRef } from '@market/core'
import type { Journal, Taking } from './journal.ts'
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
  private onSigned?: (tx: TxRef) => void
  /** Payments that a request is dealing with right now. */
  private readonly inHand = new Set<string>()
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

  /**
   * Take a payment and put it to use, with the one call that `use` makes
   * through `spend`. If that does not work out, the payer gets it back.
   */
  async take<T>(payment: PaymentPayload, price: PaymentRequirements, use: (spend: (call: Call) => Promise<SentTx>) => Promise<T>): Promise<{ result: T; receipt: SettleResponse }> {
    const { receipt, taking } = await this.collect(payment, price)
    try {
      const result = await use((call) => this.spend(taking, call))
      this.opts.journal.done(taking.tx.hash)
      return { result, receipt }
    } catch (e) {
      const why = e instanceof RequestError ? e.message : 'something went wrong on our side'
      this.log(`payment ${taking.tx.hash} could not be used: ${errText(e)}`)
      // It may have been used all the same. `recover` finds out later.
      if (e instanceof TxUnknownError) throw new RequestError(500, 'the network does not say yet whether this worked. If it did not, your payment will be sent back.')
      const back = await this.giveBack(taking).then(
        (hash) => `Your payment was sent back (${hash}).`,
        (e2) => {
          this.log(`payment ${taking.tx.hash} could not be sent back yet: ${errText(e2)}`)
          return 'Your payment will be sent back.'
        },
      )
      throw new RequestError(e instanceof RequestError ? e.status : 500, `${why}. ${back}`)
    } finally {
      this.inHand.delete(taking.tx.hash)
    }
  }

  /** Check a payment and send it on. */
  private collect(payment: PaymentPayload, price: PaymentRequirements): Promise<{ receipt: SettleResponse; taking: Taking }> {
    const { sponsor, journal, market } = this.opts
    // The library takes the account's next sequence number itself, so nothing else may do that meanwhile.
    return sponsor.inTurn(async () => {
      const { isValid, payer, invalidMessage, invalidReason } = await this.scheme.verify(payment, price)
      if (!isValid || !payer) throw new RequestError(402, `the payment was not accepted: ${invalidMessage ?? invalidReason ?? 'it does not say who pays'}`)
      let taking: Taking | undefined
      this.onSigned = (tx) => {
        taking = { payer, amount: price.amount, tx }
        this.inHand.add(tx.hash)
        journal.add(taking)
      }
      try {
        const receipt = await this.scheme.settle(payment, price)
        if (receipt.success && taking) return { receipt, taking }
        // The library stops waiting at some point. The payment may have arrived all the same.
        const outcome = taking && (await txOutcome(market.server, taking.tx))
        if (taking && outcome === 'success') return { receipt: { ...receipt, success: true, transaction: taking.tx.hash, errorReason: undefined }, taking }
        throw new RequestError(402, `the payment was not accepted: ${receipt.errorMessage ?? receipt.errorReason ?? 'unknown reason'}`)
      } catch (e) {
        if (taking) this.inHand.delete(taking.tx.hash)
        throw e
      } finally {
        this.onSigned = undefined
      }
    })
  }

  /** Make a call with a payment's money, and note its transaction before it is sent. */
  private spend({ tx }: Taking, call: Call): Promise<SentTx> {
    const { market, operator, journal } = this.opts
    return market.send(operator, call, (use) => journal.using(tx.hash, use))
  }

  private async giveBack(taking: Taking): Promise<string> {
    const { hash } = await this.spend(taking, calls.refundPaid(taking.payer, BigInt(taking.amount)))
    this.opts.journal.done(taking.tx.hash)
    return hash
  }

  /**
   * Look after payments that were left halfway, by a crash or by a network
   * that did not answer: whatever arrived and was not used is sent back.
   */
  async recover(): Promise<void> {
    const { market, journal } = this.opts
    for (const taking of journal.all.filter((t) => !this.inHand.has(t.tx.hash))) {
      const { tx, use } = taking
      const [paid, used] = [await txOutcome(market.server, tx), use ? await txOutcome(market.server, use) : 'never']
      if (paid === 'failed' || paid === 'expired' || used === 'success') journal.done(tx.hash)
      else if (paid === 'success' && (used === 'never' || used === 'failed' || used === 'expired')) {
        const hash = await this.giveBack(taking)
        this.log(`payment ${tx.hash} of ${stroopsToXlm(BigInt(taking.amount))} XLM was not used, and is sent back (${hash})`)
      } // Otherwise the network does not know yet, or no longer. Never guess about money.
    }
  }

  /** Do that now and then. */
  start(everyMs = 60_000): void {
    setInterval(() => void this.recover().catch((e) => this.log(`could not look after earlier payments: ${errText(e)}`)), everyMs).unref()
  }
}
