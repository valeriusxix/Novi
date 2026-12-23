import type { Keypair, rpc } from '@stellar/stellar-sdk'
import {
  AUTH_HEADER,
  auditReceipts,
  channelNumber,
  chargedReceipts,
  closeIsEffective,
  jobHash,
  MarketContract,
  newSalt,
  parseReceiptList,
  readChannel,
  refundChannel,
  RESTORE_BATCH,
  resultHash,
  rpcServer,
  signCommitment,
  signRequest,
  startClose,
  stroopsToXlm,
  TESTNET,
  validateJob,
  verifyCommitment,
  verifyReceipt,
  xlmToStroops,
  type Auction,
  type AuditResult,
  type JobOrder,
  type JobSpec,
  type JobStatus,
  type SignedReceipt,
} from '../../core/src/index.ts'

export { openChannel, readChannel, xlmToStroops, stroopsToXlm } from '../../core/src/index.ts'
export type { JobSpec, JobStatus, SignedReceipt, AuditResult } from '../../core/src/index.ts'

export interface RentResult {
  jobId: string
  /** done: finished and paid; stopped: cut off at max_spend; failed: the host could not run it. */
  state: 'done' | 'stopped' | 'failed'
  output?: unknown
  seconds: number
  /** Stroops paid for this job. */
  spent: string
  spentXlm: string
  /** The auction it was sold in, in the market contract. */
  auction: number
  hostId: number
  pricePerSecXlm: string
  resultHash?: string
  stopReason?: string
  receipt: SignedReceipt
}

export interface MarketClientOptions {
  /** The relay's address. It must be https://, unless it is on this machine or allowHttp is set. */
  relayUrl: string
  /**
   * Allow a plain http:// relay address that is not on this machine. Off by default, because
   * over plain HTTP anyone on the way can read the jobs and results and change the relay's answers.
   */
  allowHttp?: boolean
  /** The one-way channel (C...) that pays the relay. */
  channel: string
  /** The channel's commitment key: signs the per-second vouchers. */
  key: Keypair
  /** The market contract (C...). What the relay says about an auction is checked there before anything is paid. */
  market: string | MarketReader
  passphrase?: string
  /** Cumulative already committed on this channel (0 for a new channel). */
  cumulative?: bigint
  /** Pay the next second when less than this much paid time is left. */
  payAheadMs?: number
  /**
   * The most this client pays for one second (stroops as bigint, or XLM as a
   * string). It is the ceiling of every auction, unless a job sets a lower one.
   */
  maxPricePerSec?: bigint | string
  pollMs?: number
  /**
   * The relay's public key (G...), if you know it. Receipts must be signed by
   * it and requests are signed for it. Without it the client reads the
   * channel on chain and uses its payee (`to`), and refuses a relay whose
   * `/info` names any other key.
   */
  relayKey?: string
  /**
   * Soroban RPC, used to read the channel on chain: its payee (when
   * `relayKey` is not given) and, in `sync()`, its withdrawn amount.
   * Defaults to testnet RPC.
   */
  server?: rpc.Server
}

/** What the client reads from the market contract. */
export type MarketReader = Pick<MarketContract, 'auction' | 'anchor'>

export interface RentOptions {
  /** The most to spend on this job (stroops as bigint, or XLM as a string like "0.05"). Only you and the relay know it. */
  maxSpend: bigint | string
  /** The most to pay per second. Hosts see it, and bid below it. Default: the client's own `maxPricePerSec`. */
  maxPricePerSec?: bigint | string
  /** The longest the job may run. Hosts see it too. Default 60. */
  maxSeconds?: number
  onStatus?: (status: JobStatus) => void
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** An error answer from the relay, with its HTTP status. */
export class RelayHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The relay could not be reached, did not answer in time, or something in between answered in its place. */
export class RelayUnreachableError extends Error {}

/** Longest one request to the relay may take. It may have to read the chain and wait for a host first. */
const REQUEST_MS = 45_000
/** A free server that went to sleep takes up to a minute to wake. */
const WAKE_MS = 90_000
/** Closing sends two transactions and waits for both. */
const CLOSE_MS = 240_000
/** Longest an auction may take, with an hour of bidding at most and the transactions around it. */
const AUCTION_MS = 65 * 60_000
/** How long to wait for the chain to show what the relay says, or for a host to be paid. */
const CHAIN_LAG_MS = 45_000
/** How long to keep trying when a request fails for a reason that may pass. */
const PATIENCE_MS = 20_000
/** Answers that mean "not right now": too many requests, or the relay cannot reach a host or the chain, or is busy. */
const PASSING = [429, 502, 503, 504]
const SECONDS_PER_LEDGER = 5

/** What the relay holds for a channel. */
interface ChannelSummary {
  cumulative: string
  receipts: number
  sig: string | null
  closed?: ClosedChannel | null
}

export interface ClosedChannel {
  closeTx?: string
  anchorTx?: string
  root: string
  count: number
  total: string
}

/** How far taking the deposit back without the relay has come. See `MarketClient.reclaim`. */
export interface ReclaimStep {
  /** waiting: the channel's refund wait is not over yet. refunded: the balance is back with its payer. */
  state: 'waiting' | 'refunded'
  /** The transaction this call sent, if it sent one. */
  tx?: string
  /** About how long until the balance can be taken back. */
  waitSeconds?: number
}

/**
 * Rents compute through a market relay, one second at a time.
 *
 * Each job goes up for auction. The client checks on chain that the host and
 * the price the relay names are what the auction came to, which the market
 * contract only records with a proof. Then it pays: every second is paid with a signed cumulative voucher on the channel. The
 * client never signs past `maxSpend` for a job, so the host stops the job
 * when the budget runs out. The relay's receipts are checked as they arrive
 * and kept for audit.
 *
 * Requests that fail for a passing reason are tried again. That is safe for
 * payments too: the same voucher can only count once.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * The relay address without a trailing slash. Refuses anything but https://, except an
 * address on this machine (for local runs and tests) or when the caller allows plain http.
 */
export function checkRelayUrl(relayUrl: string, allowHttp: boolean): string {
  let url: URL
  try {
    url = new URL(relayUrl)
  } catch {
    throw new Error(`relay address ${relayUrl} is not a valid URL`)
  }
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost')
  if (url.protocol === 'http:' && !local && !allowHttp)
    throw new Error(`relay address ${relayUrl} uses plain http, so anyone on the way could read the jobs; use https (or allowHttp for a relay you trust on a private network)`)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`relay address ${relayUrl} must start with https://`)
  return relayUrl.replace(/\/+$/, '')
}

export class MarketClient {
  readonly channel: string
  /** Receipts of the jobs this channel was charged for, oldest first. */
  readonly receipts: SignedReceipt[] = []
  private relayUrl: string
  private key: Keypair
  private passphrase: string
  private cumulative: bigint
  /** Highest amount signed in the current job. At most one second ahead of `cumulative`. */
  private offered = 0n
  /** A job was left without a clear end, so ask the relay where the channel is before the next one. */
  private inDoubt = false
  private payAheadMs: number
  private maxPricePerSec?: bigint
  private pollMs: number
  private relayKey?: string
  private pinnedRelayKey?: string
  private server?: rpc.Server
  private market: MarketReader
  private queue: Promise<unknown> = Promise.resolve()

  constructor(opts: MarketClientOptions) {
    this.relayUrl = checkRelayUrl(opts.relayUrl, opts.allowHttp ?? false)
    this.channel = opts.channel
    this.key = opts.key
    this.passphrase = opts.passphrase ?? TESTNET.passphrase
    this.cumulative = opts.cumulative ?? 0n
    this.payAheadMs = opts.payAheadMs ?? 700
    if (opts.maxPricePerSec !== undefined) this.maxPricePerSec = stroops(opts.maxPricePerSec)
    this.pollMs = opts.pollMs ?? 200
    this.server = opts.server
    this.market = typeof opts.market === 'string' ? new MarketContract(this.chainServer, opts.market) : opts.market
    this.pinnedRelayKey = opts.relayKey
  }

  private get chainServer(): rpc.Server {
    this.server ??= rpcServer()
    return this.server
  }

  /** Total committed on the channel so far, in stroops. */
  get spent(): bigint {
    return this.cumulative
  }

  // ── Requests ───────────────────────────────────────────────────────────────

  /**
   * A request to the relay, signed with the channel key for this relay only.
   * Tried again for a while if it fails for a passing reason, each time with a
   * new signature. Everything the relay offers is safe to ask for twice.
   */
  private async call<T>(method: 'GET' | 'POST', path: string, data?: unknown, timeoutMs = REQUEST_MS): Promise<T> {
    const relayKey = await this.relayPublicKey()
    const body = data === undefined ? '' : JSON.stringify(data)
    let resigned = false
    return this.patiently(
      () => this.fetchJson<T>(method, path, body, { [AUTH_HEADER]: signRequest(this.key, relayKey, method, path, body) }, timeoutMs),
      (e) => {
        // A browser or proxy may repeat a request by itself, and the relay takes each signed one only once.
        if (e.status !== 401 || resigned) return false
        resigned = true
        return true
      },
    )
  }

  /** Run `fn` until it works, fails for good, or has failed for `PATIENCE_MS`. */
  private async patiently<T>(fn: () => Promise<T>, alsoRetry: (e: RelayHttpError) => boolean = () => false): Promise<T> {
    const giveUpAt = Date.now() + PATIENCE_MS
    for (let wait = 250; ; wait = Math.min(2 * wait, 4000)) {
      try {
        return await fn()
      } catch (e) {
        const again = e instanceof RelayUnreachableError || (e instanceof RelayHttpError && (PASSING.includes(e.status) || alsoRetry(e)))
        if (!again || Date.now() + wait > giveUpAt) throw e
        await sleep(wait)
      }
    }
  }

  private async fetchJson<T>(method: 'GET' | 'POST', path: string, body: string, headers: Record<string, string>, timeoutMs: number): Promise<T> {
    let res: Response
    let text: string
    try {
      res = await fetch(`${this.relayUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: method === 'GET' ? undefined : body,
        signal: AbortSignal.timeout(timeoutMs),
      })
      text = await res.text()
    } catch (e) {
      throw new RelayUnreachableError(`the relay at ${this.relayUrl} did not answer (${e instanceof Error ? e.message : e})`)
    }
    let json: (T & { error?: string }) | undefined
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    if (json === undefined || json === null) {
      // Not the relay's words. With a 5xx it is the server in front of it, saying the relay is starting or gone.
      if (res.status >= 500) throw new RelayUnreachableError(`the relay at ${this.relayUrl} is not up (status ${res.status})`)
      throw new RelayHttpError(res.status, `${this.relayUrl} does not answer like a market relay (status ${res.status})`)
    }
    if (!res.ok) throw new RelayHttpError(res.status, `relay ${res.status}: ${json.error ?? 'error'}`)
    return json
  }

  /**
   * The relay's key, checked before it is trusted: it must be the pinned
   * `relayKey` or, without one, the channel's payee on chain. `/info` naming
   * any other key (a wrong URL, or someone in the middle) is refused.
   */
  async relayPublicKey(): Promise<string> {
    if (this.relayKey) return this.relayKey
    const expected = this.pinnedRelayKey ?? (await readChannel(this.chainServer, this.channel)).to
    const info = await this.patiently(() => this.fetchJson<{ relay?: unknown }>('GET', '/info', '', {}, WAKE_MS))
    if (info.relay !== expected) {
      throw new Error(`relay at ${this.relayUrl} says its key is ${String(info.relay)}, but this channel pays ${expected}`)
    }
    this.relayKey = expected
    return expected
  }

  /** Jobs, syncs and closes on one channel must not mix, so each waits for the one before it. */
  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** The body of a request that carries a voucher. */
  private voucher(amount: bigint): { amount: string; sig: string } {
    return { amount: amount.toString(), sig: signCommitment(this.key, this.channel, amount, this.passphrase).toString('base64') }
  }

  // ── Jobs ───────────────────────────────────────────────────────────────────

  /**
   * Sign and send the next second. The amount only goes up once the relay
   * confirms it took the last one, so after a lost answer this sends the very
   * same voucher again.
   */
  private async payNext(jobId: string, price: bigint, cap: bigint): Promise<JobStatus> {
    const amount = this.cumulative + price
    if (amount > cap) throw new Error(`paying another second would pass max_spend (cumulative ${amount} > ${cap})`)
    this.offered = amount
    return this.counted(await this.call<JobStatus>('POST', `/jobs/${jobId}/pay`, this.voucher(amount)))
  }

  /** Go up to the total the relay reports, but only as far as this client has signed. */
  private counted(st: JobStatus): JobStatus {
    const total = BigInt(st.cumulative)
    if (total > this.cumulative && total <= this.offered) this.cumulative = total
    return st
  }

  /**
   * Ask for a job. If the relay and this client do not agree on where the
   * channel is (another session used it, or the relay lost some of its
   * records), sort that out first.
   */
  private async createJob(order: Omit<JobOrder, 'channel'>): Promise<JobStatus> {
    if (!this.inDoubt) {
      const { cumulative, receipts } = await this.call<ChannelSummary>('GET', `/channels/${this.channel}`)
      this.inDoubt = BigInt(cumulative) !== this.cumulative || receipts !== this.receipts.length
    }
    if (this.inDoubt) await this.syncNow()
    // 409: the channel's last job is still ending.
    const st = await this.patiently(() => this.call<JobStatus>('POST', '/jobs', { channel: this.channel, ...order }), (e) => e.status === 409)
    if (BigInt(st.cumulative) !== this.cumulative) {
      throw new Error(`relay says the channel is at ${st.cumulative} stroops, this client is at ${this.cumulative}`)
    }
    return st
  }

  /** Wait until the job's auction is over. */
  private async awaitHost(st: JobStatus, onStatus: (st: JobStatus) => void): Promise<JobStatus> {
    const deadline = Date.now() + AUCTION_MS
    while (st.state === 'bidding') {
      if (Date.now() > deadline) throw new Error('the auction did not end in time')
      await sleep(Math.max(this.pollMs, 500))
      st = await this.call<JobStatus>('GET', `/jobs/${st.jobId}`)
      onStatus(st)
    }
    if (st.state !== 'pending') throw new Error(`the job did not run, and was not charged: ${st.stopReason ?? 'no reason given'}`)
    return st
  }

  /**
   * Check on chain that the relay's answer is how the auction ended: this very
   * job, this host, this price. The contract only takes an outcome with a proof
   * that it follows from the hosts' sealed bids, so the relay cannot make one up.
   */
  private async checkAward(st: JobStatus, hash: string, maxPrice: bigint): Promise<Auction & { price: bigint }> {
    const giveUpAt = Date.now() + CHAIN_LAG_MS / 3 // the relay drops a job that is not paid for after 30 seconds
    for (;;) {
      const auction = await this.market.auction(st.auction!).catch((e) => {
        if (Date.now() > giveUpAt) throw e
      })
      if (auction && auction.state !== 'open') {
        const { price, winner } = auction
        if (auction.job !== hash) throw new Error(`auction ${auction.id} was not for this job`)
        if (price === undefined || winner !== st.hostId || price.toString() !== st.pricePerSec) {
          throw new Error(`the relay says host ${st.hostId} won at ${st.pricePerSec} stroops a second, but on chain auction ${auction.id} went to ${winner ?? 'nobody'} at ${price ?? 0}`)
        }
        if (price > maxPrice) throw new Error(`the auction came to ${stroopsToXlm(price)} XLM a second, more than the ${stroopsToXlm(maxPrice)} XLM this job may cost`)
        return { ...auction, price }
      }
      if (Date.now() > giveUpAt) throw new Error(`auction ${st.auction} is not over on chain, whatever the relay says`)
      await sleep(1000)
    }
  }

  /**
   * Have one job auctioned, run it on the host that won and pay for it by the
   * second, never past `maxSpend`. A job that failed is not charged: its result
   * has `state: 'failed'` and nothing spent. One that no host wanted for the
   * price throws.
   */
  rentCompute(job: JobSpec, opts: RentOptions): Promise<RentResult> {
    return this.inTurn(() => this.runJob(job, opts))
  }

  private async runJob(job: JobSpec, opts: RentOptions): Promise<RentResult> {
    const err = validateJob(job)
    if (err) throw new Error(err)
    const maxSpend = stroops(opts.maxSpend)
    const maxPrice = opts.maxPricePerSec === undefined ? this.maxPricePerSec : stroops(opts.maxPricePerSec)
    if (maxPrice === undefined) throw new Error('set maxPricePerSec, the most to pay for one second')
    if (this.maxPricePerSec !== undefined && maxPrice > this.maxPricePerSec) throw new Error(`this client pays at most ${stroopsToXlm(this.maxPricePerSec)} XLM a second`)
    if (maxSpend < maxPrice) throw new Error(`max_spend ${stroopsToXlm(maxSpend)} XLM is less than one second at ${stroopsToXlm(maxPrice)} XLM`)
    const maxSeconds = opts.maxSeconds ?? 60
    const salt = newSalt()
    const hash = jobHash(job, salt)
    const relayKey = await this.relayPublicKey()

    let st = await this.createJob({ spec: job, salt, maxPricePerSec: maxPrice.toString(), maxSeconds })
    opts.onStatus?.(st)
    const { jobId } = st
    st = await this.awaitHost(st, (s) => opts.onStatus?.(s))
    const { price, id: auction } = await this.checkAward(st, hash, maxPrice)

    const startCumulative = this.cumulative
    const report = (s: JobStatus) => {
      opts.onStatus?.(s)
      return s
    }
    // The budget is counted here, from what this client has signed, never from
    // what the relay reports: no voucher goes past startCumulative + maxSpend.
    const mostSeconds = Math.min(Number(maxSpend / price), maxSeconds)
    const cap = startCumulative + BigInt(mostSeconds) * price
    this.inDoubt = true // until the job has ended and its receipt checks out
    try {
      st = report(await this.payNext(jobId, price, cap))
      // The client keeps its own clock: it never pays for a second before the ones it already paid
      // for have nearly passed, whatever the relay says is due, so it cannot be billed faster than real time.
      const firstPaidAt = Date.now()
      const clockAllows = () => {
        const paid = Number((this.cumulative - startCumulative) / price)
        return Date.now() >= firstPaidAt + paid * 1000 - this.payAheadMs - 200
      }
      const deadline = Date.now() + mostSeconds * 1000 + 30_000
      let stopPaying = false
      while (isOpen(st)) {
        if (Date.now() > deadline) throw new Error(`job ${jobId} did not end in time`)
        if (!stopPaying && st.payDueInMs < this.payAheadMs && this.cumulative + price <= cap && clockAllows()) {
          const before = this.cumulative
          try {
            st = report(await this.payNext(jobId, price, cap))
            if (this.cumulative > before || !isOpen(st)) continue
          } catch (e) {
            if (!endsPayment(e)) throw e
            stopPaying = true
          }
        }
        await sleep(this.pollMs)
        st = report(this.counted(await this.call<JobStatus>('GET', `/jobs/${jobId}`)))
      }
    } catch (e) {
      throw e instanceof RelayHttpError && e.status === 404 ? await this.lostJob(startCumulative) : e
    }

    const { receipt } = st
    if (!receipt) {
      // A job that never started has none, and was not charged.
      if (st.state === 'failed' && this.cumulative === startCumulative) throw new Error(`the job did not run, and was not charged: ${st.stopReason ?? 'no reason given'}`)
      throw new Error('relay ended the job without a receipt')
    }
    if (!verifyReceipt(receipt, relayKey)) throw new Error('receipt is not signed by the relay')
    const r = receipt.receipt
    // A failed job is not charged, so the relay goes back to the voucher from before it. It never goes up here.
    const end = BigInt(r.cumulative)
    if (r.channel !== this.channel || BigInt(r.amount) !== end - startCumulative || end < startCumulative || !(st.state === 'failed' ? end <= this.cumulative : end === this.cumulative)) {
      throw new Error('receipt does not match what this client paid')
    }
    // The receipt must describe this job: its id, the spec sent and the output returned.
    const expectedResult = st.state === 'done' ? resultHash(st.output) : resultHash(null)
    if (
      r.job !== jobId ||
      r.auction !== auction ||
      r.jobHash !== hash ||
      r.resultHash !== expectedResult ||
      (st.resultHash !== undefined && st.resultHash !== r.resultHash) ||
      r.hostId !== st.hostId ||
      r.seconds !== st.paidSeconds ||
      BigInt(r.pricePerSec) !== price ||
      r.outcome !== st.state
    ) {
      throw new Error('receipt does not describe the job this client ran')
    }
    const spent = end - startCumulative
    this.cumulative = end
    if (spent > 0n) this.receipts.push(receipt)
    this.inDoubt = false
    return {
      jobId,
      state: st.state as RentResult['state'],
      output: st.output,
      seconds: st.paidSeconds,
      spent: spent.toString(),
      spentXlm: stroopsToXlm(spent),
      auction,
      hostId: r.hostId,
      pricePerSecXlm: stroopsToXlm(price),
      resultHash: st.resultHash,
      stopReason: st.stopReason,
      receipt,
    }
  }

  /**
   * The relay does not know the job any more: it restarted and lost it. Agree
   * with it on what the channel has paid, and say what that means for the job.
   */
  private async lostJob(startCumulative: bigint): Promise<Error> {
    try {
      await this.syncNow()
    } catch {
      return new Error('the relay restarted and no longer has this job; what it cost will be settled when the channel is next used')
    }
    const cost = this.cumulative - startCumulative
    return new Error(`the relay restarted and no longer has this job; ${cost > 0n ? `it was charged ${stroopsToXlm(cost)} XLM` : 'it was not charged'}`)
  }

  // ── Keeping in step with the relay ─────────────────────────────────────────

  /**
   * Agree with the relay on where the channel is, for example after a restart
   * of either side. The next job does this by itself if it is needed.
   *
   * A higher total than this client knows of is only taken from the relay if
   * it shows this key's own signature for it, or (with no signature) if it is
   * exactly what the channel has already paid out on chain, so a relay cannot
   * make the client skip ahead. Receipts the relay no longer has are handed
   * back to it, so that they are anchored when the channel closes.
   */
  sync(): Promise<void> {
    return this.inTurn(async () => void (await this.syncNow()))
  }

  /** 409: a job is still ending, or the relay's records changed in between. Look again. */
  private syncNow(): Promise<ChannelSummary> {
    return this.patiently(
      () => this.syncOnce(),
      (e) => e.status === 409,
    )
  }

  private async syncOnce(): Promise<ChannelSummary> {
    const relayKey = await this.relayPublicKey()
    const summary = await this.call<ChannelSummary>('GET', `/channels/${this.channel}`)
    let theirs = BigInt(summary.cumulative)
    if (theirs > this.cumulative) {
      const backed = summary.sig
        ? verifyCommitment(this.key.publicKey(), this.channel, theirs, Buffer.from(summary.sig, 'base64'), this.passphrase)
        : (await readChannel(this.chainServer, this.channel)).withdrawn === theirs
      if (!backed) throw new Error("relay cumulative is not backed by this key's signature or the channel on chain")
      this.cumulative = theirs
    }

    const listed = parseReceiptList(await this.call('GET', `/channels/${this.channel}/receipts`))
    const known = listed.filter((r) => verifyReceipt(r, relayKey) && r.receipt.channel === this.channel && BigInt(r.receipt.cumulative) <= this.cumulative)
    const lost = this.receipts.length > known.length && known.length === listed.length && known.every((r, i) => r.sig === this.receipts[i].sig)
    if (lost && !summary.closed) {
      for (let have = known.length; have < this.receipts.length; have += RESTORE_BATCH) {
        const batch = this.receipts.slice(have, have + RESTORE_BATCH)
        // Signed before, when those jobs were paid for: this gives the relay nothing new.
        const { amount, sig } = this.voucher(BigInt(batch[batch.length - 1].receipt.cumulative))
        theirs = BigInt((await this.call<ChannelSummary>('POST', `/channels/${this.channel}/restore`, { have, receipts: batch, amount, sig })).cumulative)
      }
      if (theirs > this.cumulative) throw new Error('relay counts more than this client has signed for')
    } else if (!lost) {
      // Every receipt either side has. For the same job the relay's copy counts: that is the one it anchors.
      const jobs = new Map([...this.receipts, ...known].map((r) => [r.receipt.job, r]))
      this.receipts.splice(0, this.receipts.length, ...chargedReceipts([...jobs.values()]))
    }
    // Going down is always fine: the relay charged less than this client was ready to pay.
    this.cumulative = theirs
    this.inDoubt = false
    return summary
  }

  // ── Closing ────────────────────────────────────────────────────────────────

  /**
   * Ask the relay to close the channel at the last voucher, so the rest goes
   * back to its payer, and to anchor the receipts root. Asking again is safe.
   */
  close(): Promise<ClosedChannel> {
    const attempt = async () => {
      const { closed } = await this.syncNow()
      if (closed) return closed
      // The contract closes on a voucher only, and the relay may hold none: nothing was
      // charged yet, or it lost it. This one is for what both sides just agreed on. So is the
      // number of receipts, for a relay that restarts right now and would anchor none.
      const request = { ...this.voucher(this.cumulative), receipts: this.receipts.length }
      return this.call<ClosedChannel>('POST', `/channels/${this.channel}/close`, request, CLOSE_MS)
    }
    // 409: that is not what the relay has any more. Sync and ask again.
    return this.inTurn(() => this.patiently(attempt, (e) => e.status === 409))
  }

  /**
   * Take the deposit back without the relay, for when it is gone or does not
   * close the channel. This needs the key that opened the channel, and two
   * steps: the first call starts the channel's refund wait (in which the relay
   * can still collect what it holds vouchers for), and a call after the wait
   * returns the balance. Calling it more often does no harm.
   */
  async reclaim(): Promise<ReclaimStep> {
    const server = this.chainServer
    const me = this.key.publicKey()
    let cfg = await readChannel(server, this.channel)
    if (cfg.from !== me) throw new Error(`only the account that opened this channel (${cfg.from}) can take its balance back`)
    let tx: string | undefined
    if (cfg.closeEffectiveAtLedger === undefined) {
      tx = (await startClose(server, this.key, this.channel)).hash
      cfg = await readChannel(server, this.channel)
    }
    if (!closeIsEffective(cfg)) {
      const ledgers = cfg.closeEffectiveAtLedger === undefined ? cfg.refundWaitingPeriod : cfg.closeEffectiveAtLedger - (cfg.latestLedger ?? 0)
      return { state: 'waiting', tx, waitSeconds: Math.max(1, ledgers) * SECONDS_PER_LEDGER }
    }
    if ((await channelNumber(server, me, this.channel, 'balance')) === 0n) return { state: 'refunded', tx }
    return { state: 'refunded', tx: (await refundChannel(server, this.key, this.channel)).hash }
  }

  /** Check the kept receipts against the chain. Hosts are paid a few seconds after a job, so this waits for the last one if it has to. */
  async audit(): Promise<ChannelAudit> {
    const relayKey = await this.relayPublicKey()
    const giveUpAt = Date.now() + CHAIN_LAG_MS
    for (;;) {
      const audit = await auditChannel(this.market, this.channel, relayKey, this.receipts)
      if (!audit.unfinished || Date.now() > giveUpAt) return audit
      await sleep(2000)
    }
  }
}

const stroops = (amount: bigint | string) => (typeof amount === 'bigint' ? amount : xlmToStroops(amount))

const isOpen = (st: JobStatus) => st.state === 'pending' || st.state === 'running'

/**
 * The relay takes no more seconds for this job, or cannot right now: 402 (its
 * time limit, or the channel is out of funds), 409 (the channel is closing) or
 * a failure that did not pass in time. Then stop paying and wait for the
 * receipt for the seconds already paid, instead of dropping the job.
 */
function endsPayment(e: unknown): boolean {
  return e instanceof RelayUnreachableError || (e instanceof RelayHttpError && [402, 409, ...PASSING].includes(e.status))
}

export interface ChannelAudit extends AuditResult {
  anchored?: { count: number; total: string; ledger: number }
  /** A host has not been paid for one of these jobs yet. */
  unfinished: boolean
}

/**
 * Audit a channel's receipts against the chain: they are the ones the relay
 * anchored, and for each, the auction it names shows the same job, host and
 * price, and that the host was paid for the same seconds. Anyone holding the
 * receipts can run this.
 */
export async function auditChannel(market: MarketReader, channel: string, relay: string, receipts: SignedReceipt[]): Promise<ChannelAudit> {
  const anchor = await market.anchor(channel)
  const res = auditReceipts(receipts, { relay, channel, expectedRoot: anchor?.root.toString('hex') })
  const problems = [...res.problems]
  if (!anchor) problems.push('no receipts root is anchored for this channel')
  else if (res.count !== anchor.count || res.total !== anchor.total) problems.push('receipt count or total differs from the anchor')

  let unfinished = false
  const seen = new Set<number>()
  for (const { receipt: r } of chargedReceipts(receipts)) {
    const problem = (what: string) => problems.push(`receipt for job ${r.job}: ${what}`)
    if (seen.has(r.auction)) problem(`auction ${r.auction} is on another receipt too`)
    seen.add(r.auction)
    const a = await market.auction(r.auction).catch(() => undefined)
    if (!a) problem(`auction ${r.auction} could not be read`)
    else if (a.job !== r.jobHash || a.winner !== r.hostId || a.price?.toString() !== r.pricePerSec) problem(`auction ${r.auction} shows another job, host or price`)
    else if (a.state === 'awarded' || a.state === 'accepted') {
      unfinished = true
      problem('the host is not paid yet')
    } else if (r.outcome !== 'failed' && (a.state !== 'paid' || a.seconds !== r.seconds)) problem(`the host was paid for ${a.seconds} seconds`)
  }
  return {
    ...res,
    ok: problems.length === 0,
    problems,
    unfinished,
    anchored: anchor && { count: anchor.count, total: anchor.total.toString(), ledger: anchor.ledger },
  }
}
