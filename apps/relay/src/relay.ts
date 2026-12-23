import { randomUUID } from 'node:crypto'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import {
  ChannelNotFoundError,
  closeIsEffective,
  hostResultDigest,
  isSalt,
  jobHash,
  MIN_REFUND_WAIT_LEDGERS,
  receiptProblem,
  receiptsRoot,
  RESTORE_BATCH,
  resultHash,
  signReceipt,
  txLink,
  validateJob,
  verifyCommitment,
  verifyReceipt,
  type JobOrder,
  type JobSpec,
  type JobState,
  type JobStatus,
  type SignedReceipt,
} from '../../../packages/core/src/index.ts'
import { Auctions, type AuctionsOptions } from './auctions.ts'
import type { HostInfo, RelayChain } from './chain.ts'
import { hostFetch, type HostFetch, type PrivateHosts } from './hostFetch.ts'
import { HostCallError, Hosts, hostText } from './hosts.ts'
import { ClientLimiter, TokenBucket } from './limits.ts'
import { Payouts } from './payouts.ts'
import type { ClosedChannel, RelayStore, SavedChannel, SavedDue } from './store.ts'
import { TxQueue } from './txqueue.ts'
import { errText, RelayError, withTimeout } from './util.ts'

export { TxQueue } from './txqueue.ts'
export { RelayError } from './util.ts'

/**
 * The relay.
 *
 * Agents pay it per second through a one-way channel. It puts each job up for
 * auction (auctions.ts), runs it on the host that won and pays that host. Hosts
 * never learn which channel a job came from, and the chain shows auctions
 * without a renter, and channels without their jobs. The relay is a single
 * trusted party in this build (see the README): it sees channels and job
 * contents, but not who funded the channel, because channels are funded from
 * Nethermind's private pool.
 */

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** An ended job can be asked about for this long. Its receipt stays with the channel. */
const KEEP_ENDED_JOB_MS = 10 * MINUTE
/** A channel the relay holds nothing for is forgotten once its agent has been quiet this long. */
const FORGET_QUIET_MS = 10 * MINUTE
/** A closed channel is remembered this long, for an agent that asks again. */
const KEEP_CLOSED_MS = DAY
/** Channels with nothing at stake are read from the chain this often. */
const QUIET_CHECK_MS = 10 * MINUTE
/** Extend a channel contract's life when it has less than about 3 days left. */
const LOW_LIFE_LEDGERS = 51_840
const EXTEND_EVERY_MS = 60 * MINUTE
/** Most transactions remembered in `txs`. */
const KEEP_TXS = 200

type ChainChannel = Awaited<ReturnType<RelayChain['readChannel']>>

interface ChannelState {
  channel: string
  commitmentKey: string
  deposited: bigint
  /** Highest amount withdrawn on chain (by settle or close) that the relay knows of. */
  withdrawn: bigint
  /** What the contract still held at the last read. */
  balance: bigint
  /** When the chain was last read for this channel (0: not since the relay started). */
  checkedAt: number
  /** Ledgers until the contract's data expires, at the last read. */
  lifeLeft?: number
  /** When its life was last extended. */
  extendedAt: number
  /** A chain read in flight, shared by everyone who wants a fresh view. */
  reading?: Promise<ChainChannel>
  /** The channel is being closed, by its payer or by the relay: take no more vouchers. */
  closing?: boolean
  /** The close has taken effect on chain, so the payer can take back what is left. */
  closeEffective?: boolean
  /** The relay is to close the channel, and tries until it is done. */
  closeWanted?: boolean
  closeTx?: string
  closed?: ClosedChannel
  closedAt?: number
  /** Highest cumulative amount the relay holds a signature for. */
  cumulative: bigint
  sig?: Buffer
  /** A settle on its way, and the amount it collects. */
  settling?: { amount: bigint; done: Promise<void> }
  /** Receipts of the jobs that were charged, oldest first. */
  receipts: SignedReceipt[]
  /** How many of them are in the store. */
  savedReceipts: number
  /** What a job that just ended leaves to be done on chain. It starts once it, the receipt and the channel are saved. */
  newDues: SavedDue[]
  /** The last attempt to save failed. */
  unsaved?: boolean
  /** The channel's latest job. */
  job?: RelayJob
  /** When a voucher was last taken or a job last ended. */
  lastUsedAt: number
  /** When its key last sent a request. */
  seenAt: number
  /** The last check of this channel is still going. */
  sweeping?: boolean
  /** Chain work the sweep started is still going. */
  busy?: boolean
  /** An auction costs the relay fees even if no paid job comes of it, so a channel may only have so many of those in a row. */
  failures: TokenBucket
}

/** How early a host may report a stop and still count as having run out of paid time. */
const STOP_TOLERANCE_MS = 1500

/** The host that won a job, and what it is paid. */
interface Winner {
  host: HostInfo
  hostUrl: string
  price: bigint
}

interface RelayJob {
  jobId: string
  channel: string
  /** Kept, with its salt, until the host has it. */
  spec?: JobSpec
  salt?: string
  /** Salted, as in the auction. */
  jobHash: string
  maxPrice: bigint
  maxSeconds: number
  auction?: number
  /** Set once the auction is over. */
  won?: Winner
  cumulativeAtStart: bigint
  sigAtStart?: Buffer
  paidSeconds: number
  state: JobState
  /** When the host was found; a job still unpaid `pendingTimeoutMs` after that is dropped. */
  wonAt?: number
  /** The host is being asked to start it, so it holds a slot already. */
  starting?: boolean
  /** The address the job was asked for from, where the relay knows it: one running job each. */
  client?: string
  startedAt?: number
  endedAt?: number
  output?: unknown
  resultHash?: string
  stopReason?: string
  receipt?: SignedReceipt
}

export interface RelayOptions {
  key: Keypair
  chain: RelayChain
  /** How its auctions are held. */
  auctions: Omit<AuctionsOptions, 'chain' | 'passphrase'>
  token: string
  passphrase: string
  /**
   * Hex hash of the one-way channel wasm. A contract running any other code
   * is refused, however much its storage looks like a channel: its
   * `deposited` and its `settle`/`close` could not be trusted.
   */
  channelWasmHash: string
  /**
   * Where vouchers, receipts and unpaid payouts are kept, so a restart does
   * not lose them. Without one they live in memory only. Call `load` first.
   */
  store?: RelayStore
  /** How long the market's host list is used before it is read again. Default 10 s. */
  hostCacheMs?: number
  /** Shortest refund wait (ledgers) a channel may have. Default MIN_REFUND_WAIT_LEDGERS. */
  minRefundWaitLedgers?: number
  /** Re-read a channel from the chain once its view is this old. Default 10 s. */
  channelCheckMs?: number
  /**
   * If the chain cannot be read, keep taking vouchers on a view at most this
   * old, then refuse them until it can. Default 60 s, well inside the refund wait.
   */
  channelMaxStaleMs?: number
  /** Give up on one chain read after this long. Default 10 s. */
  chainTimeoutMs?: number
  /** Give up on a single host request after this long. Default 10 s. */
  hostTimeoutMs?: number
  /**
   * End a job this long after its paid time ran out if the host has not
   * ended it (it stopped answering, or keeps saying "running"). Default 15 s.
   */
  hostDeadAfterMs?: number
  /** A host that has not announced itself again for this long gets no new jobs. Default 3 min. */
  hostStaleMs?: number
  /** Which hosts may have an address that is not public (see `PrivateHosts`). Default none. */
  allowPrivateHosts?: PrivateHosts
  /** A job nobody has paid for after this long is dropped (default 30 s). */
  pendingTimeoutMs?: number
  /**
   * Collect a channel's vouchers once it has been idle this long, so they are
   * not lost if the relay goes away. Every settle is one more payment for a
   * watcher of the chain to see, so not too often. 0 turns it off. Default 5
   * min without a store and 60 min with one.
   */
  settleIdleMs?: number
  /**
   * Close a channel nobody has used for this long: its payer gets the rest
   * back and its receipts are anchored. 0 turns it off. Default 7 days.
   */
  closeIdleMs?: number
  /** Channels checked at once by `sweep`. Default 8. */
  sweepConcurrency?: number
  /** Lookups per second of channels the relay has not seen before, from everyone together. Default 20. */
  newChannelLookupsPerSec?: number
  /** The same for one client, with bursts of five times that. Default 2. */
  newChannelLookupsPerClient?: number
  /** A host announce re-reads the host list at most this often. Default 5 s. */
  announceRefreshMs?: number
  fetchImpl?: HostFetch
  log?: (msg: string) => void
  /** Jobs that may run at once, across all channels (default: no limit). */
  maxActiveJobs?: number
  /** Auctions that may be on at once (default 10). Each costs the relay fees, and so far nobody has paid for them. */
  maxAuctions?: number
  /** Most seconds one job may be paid for (default 3600). */
  maxJobSeconds?: number
}

export class Relay {
  readonly key: Keypair
  private chain: RelayChain
  private token: string
  private passphrase: string
  private channelWasmHash: string
  private store?: RelayStore
  private log: (msg: string) => void
  private hosts: Hosts
  private auctions: Auctions
  private payouts: Payouts
  private channels = new Map<string, ChannelState>()
  /** At most one per channel: its latest. */
  private jobs = new Map<string, RelayJob>()
  private maxActiveJobs: number
  private maxAuctions: number
  private maxJobSeconds: number
  private minRefundWait: number
  private channelCheckMs: number
  private channelMaxStaleMs: number
  private chainTimeoutMs: number
  private hostDeadAfterMs: number
  private pendingTimeoutMs: number
  private settleIdleMs: number
  private closeIdleMs: number
  private sweepConcurrency: number
  private sweeping = false
  private stopping = false
  /** Channel lookups in flight, per channel and signer, so concurrent first requests share one. */
  private lookups = new Map<string, Promise<ChannelState>>()
  /** Commitment keys of channels whose requests were refused, so repeats do not reach the chain. */
  private refusedKeys = new Map<string, string>()
  /** Channels that failed a lookup recently, so repeats do not reach the chain. */
  private failedLookups = new Map<string, { until: number; status: number; message: string }>()
  /** Limits on lookups of channels the relay has not seen: for everyone together, and for each client. */
  private lookupBucket: TokenBucket
  private clientLookups: ClientLimiter
  private locks = new Map<string, Promise<void>>()
  private txq = new TxQueue()
  /** The latest transactions the relay sent. */
  readonly txs: { label: string; hash: string }[] = []

  constructor(opts: RelayOptions) {
    if (!/^[0-9a-f]{64}$/.test(opts.channelWasmHash)) throw new Error('channelWasmHash must be 64 hex characters')
    this.key = opts.key
    this.chain = opts.chain
    this.token = opts.token
    this.passphrase = opts.passphrase
    this.channelWasmHash = opts.channelWasmHash
    this.store = opts.store
    this.log = opts.log ?? ((m) => console.log(m))
    this.maxActiveJobs = opts.maxActiveJobs ?? Infinity
    this.maxAuctions = opts.maxAuctions ?? 10
    this.maxJobSeconds = opts.maxJobSeconds ?? 3600
    this.minRefundWait = opts.minRefundWaitLedgers ?? MIN_REFUND_WAIT_LEDGERS
    this.channelCheckMs = opts.channelCheckMs ?? 10_000
    this.channelMaxStaleMs = opts.channelMaxStaleMs ?? MINUTE
    this.chainTimeoutMs = opts.chainTimeoutMs ?? 10_000
    this.hostDeadAfterMs = opts.hostDeadAfterMs ?? 15_000
    this.pendingTimeoutMs = opts.pendingTimeoutMs ?? 30_000
    this.settleIdleMs = opts.settleIdleMs ?? (opts.store ? 60 : 5) * MINUTE
    this.closeIdleMs = opts.closeIdleMs ?? 7 * DAY
    this.sweepConcurrency = Math.max(1, opts.sweepConcurrency ?? 8)
    const lookups = opts.newChannelLookupsPerSec ?? 20
    this.lookupBucket = new TokenBucket(lookups, lookups)
    const perClient = opts.newChannelLookupsPerClient ?? 2
    this.clientLookups = new ClientLimiter(perClient, 5 * perClient)
    const allowPrivate = opts.allowPrivateHosts ?? false
    this.hosts = new Hosts({
      key: opts.key,
      chain: opts.chain,
      fetch: opts.fetchImpl ?? hostFetch({ allowPrivate }),
      allowPrivate,
      log: this.log,
      cacheMs: opts.hostCacheMs ?? 10_000,
      announceRefreshMs: opts.announceRefreshMs ?? 5_000,
      staleMs: opts.hostStaleMs ?? 3 * MINUTE,
      chainTimeoutMs: this.chainTimeoutMs,
      hostTimeoutMs: opts.hostTimeoutMs ?? 10_000,
    })
    this.auctions = new Auctions({
      ...opts.auctions,
      chain: opts.chain,
      passphrase: opts.passphrase,
      send: (label, fn) => this.sendTx(label, fn, true),
      tell: (auction) => void this.hosts.tell(auction).catch((e) => this.log(`could not tell the hosts of auction ${auction}: ${errText(e)}`)),
      log: this.log,
      chainTimeoutMs: this.chainTimeoutMs,
    })
    this.payouts = new Payouts({
      chain: opts.chain,
      send: (label, fn) => this.onChain(label, fn),
      store: opts.store,
      log: this.log,
      lookupTimeoutMs: this.chainTimeoutMs,
    })
  }

  // ── Hosts ──────────────────────────────────────────────────────────────────

  /** The listed host with this key, or a 403. */
  listedHost(hostKey: string): Promise<HostInfo> {
    return this.hosts.listed(hostKey)
  }

  /** A host tells the relay where to reach it, and repeats that every minute. Only listed hosts are accepted. */
  announce(hostKey: string, url: string): Promise<HostInfo> {
    return this.hosts.announce(hostKey, url)
  }

  // ── State on disk ──────────────────────────────────────────────────────────

  /** Pick up where the relay stopped last time. Call this before it takes requests. */
  async load(): Promise<void> {
    if (!this.store) return
    const { channels, dues } = await this.store.load()
    for (const { state, receipts } of channels) this.channels.set(state.channel, this.revive(state, receipts))
    // A payout is written before the job is marked as over, and starts after. If the job still
    // counts as running, it never started, and will be worked out again when the job ends.
    const running = new Set([...this.jobs.values()].map((j) => j.auction))
    const owed: SavedDue[] = []
    for (const due of dues) {
      if (running.has(due.auction)) await this.store.forgetDue(due.auction)
      else owed.push(due)
    }
    this.payouts.resume(owed)
    if (channels.length + owed.length > 0) {
      this.log(`picked up ${channels.length} channels, ${this.jobs.size} running jobs and ${owed.length} unpaid payouts`)
    }
  }

  /**
   * Finish auctions that were won but whose job never started because the relay
   * stopped in between. Call this once after `load`.
   */
  async tidyUp(): Promise<void> {
    const mine = new Set([...this.jobs.values()].map((j) => j.auction))
    for (const { id, state, winner } of await this.chain.recentAuctions(20)) {
      if ((state !== 'awarded' && state !== 'accepted') || mine.has(id) || this.payouts.has(id)) continue
      this.nothingToPay(id, winner!)
    }
  }

  private revive(s: SavedChannel, receipts: SignedReceipt[]): ChannelState {
    const bytes = (b64?: string) => (b64 ? Buffer.from(b64, 'base64') : undefined)
    const st: ChannelState = {
      channel: s.channel,
      commitmentKey: s.commitmentKey,
      deposited: BigInt(s.deposited),
      withdrawn: BigInt(s.withdrawn),
      balance: BigInt(s.deposited) - BigInt(s.withdrawn),
      checkedAt: 0,
      extendedAt: 0,
      closing: s.closeWanted || s.closeTx !== undefined,
      closeWanted: s.closeWanted,
      closeTx: s.closeTx,
      closed: s.closed,
      closedAt: s.closedAt,
      cumulative: BigInt(s.cumulative),
      sig: bytes(s.sig),
      receipts,
      savedReceipts: receipts.length,
      newDues: [],
      lastUsedAt: s.lastUsedAt,
      seenAt: Date.now(),
      failures: newFailures(),
    }
    const last = receipts.at(-1)?.receipt
    if (s.job && last?.job === s.job.jobId) {
      // The relay stopped right after writing this job's receipt, so the job is over.
      if (BigInt(last.cumulative) !== st.cumulative) {
        st.cumulative = BigInt(last.cumulative)
        st.sig = undefined
      }
      st.unsaved = true
    } else if (s.job) {
      const { host, hostUrl, price, ...job } = s.job
      st.job = {
        ...job,
        channel: s.channel,
        won: { host, hostUrl, price: BigInt(price) },
        maxPrice: BigInt(price),
        cumulativeAtStart: BigInt(job.cumulativeAtStart),
        sigAtStart: bytes(job.sigAtStart),
        state: 'running',
      }
      this.jobs.set(job.jobId, st.job)
    }
    return st
  }

  private snapshot(st: ChannelState): SavedChannel {
    const job = st.job?.state === 'running' ? st.job : undefined
    return {
      v: 1,
      channel: st.channel,
      commitmentKey: st.commitmentKey,
      deposited: st.deposited.toString(),
      withdrawn: st.withdrawn.toString(),
      cumulative: st.cumulative.toString(),
      sig: st.sig?.toString('base64'),
      lastUsedAt: st.lastUsedAt,
      closeWanted: st.closeWanted,
      closeTx: st.closeTx,
      closed: st.closed,
      closedAt: st.closedAt,
      job: job && {
        jobId: job.jobId,
        jobHash: job.jobHash,
        auction: job.auction!,
        ...savedWinner(job.won!),
        maxSeconds: job.maxSeconds,
        cumulativeAtStart: job.cumulativeAtStart.toString(),
        sigAtStart: job.sigAtStart?.toString('base64'),
        paidSeconds: job.paidSeconds,
        startedAt: job.startedAt!,
      },
    }
  }

  /**
   * Save what changed about a channel, in the order `RelayStore` asks for,
   * then start the payouts of a job that just ended. If saving fails the relay
   * goes on from memory, but the channel gets no new jobs and its payouts wait
   * until the sweep has managed to save it. Call this under the channel's lock.
   */
  private async save(st: ChannelState): Promise<void> {
    if (this.store) {
      try {
        for (const due of st.newDues) await this.store.saveDue(due)
        if (st.savedReceipts < st.receipts.length) {
          await this.store.saveReceipts(st.channel, st.receipts, st.savedReceipts)
          st.savedReceipts = st.receipts.length
        }
        await this.store.saveChannel(this.snapshot(st))
        st.unsaved = false
      } catch (e) {
        st.unsaved = true
        this.log(`COULD NOT SAVE channel ${st.channel}, a restart now would lose its latest vouchers: ${errText(e)}`)
        return
      }
    }
    for (const due of st.newDues.splice(0)) this.payouts.start(due)
  }

  // ── Channels ───────────────────────────────────────────────────────────────

  /**
   * Only the channel's own commitment key may act on it. The signature is
   * checked first, and a channel is only read from the chain (and kept) for a
   * request its commitment key signed. Call this before taking the channel's
   * lock, so refused requests leave nothing behind. `client` is the address
   * the request came from, for the limit on lookups of new channels.
   */
  async authorize(channel: string, signer: string | null, client?: string): Promise<ChannelState> {
    const notYours = () => new RelayError(401, 'request must be signed by the channel key')
    if (!signer) throw notYours()
    if (typeof channel !== 'string' || !StrKey.isValidContract(channel)) throw new RelayError(400, 'channel must be a contract id (C...)')
    const known = this.channels.get(channel)
    if (known) {
      if (signer !== known.commitmentKey) throw notYours()
      known.seenAt = Date.now()
      return known
    }
    const refused = this.refusedKeys.get(channel)
    if (refused !== undefined && refused !== signer) throw notYours()
    const failed = this.failedLookups.get(channel)
    if (failed && failed.until > Date.now()) throw new RelayError(failed.status, failed.message)
    // Shared per channel and signer: a stranger's lookup cannot fail the owner's.
    const lookupKey = `${channel}:${signer}`
    let lookup = this.lookups.get(lookupKey)
    if (!lookup) {
      // The client's own allowance first: a client that is over it must not use up everyone's.
      if ((client !== undefined && !this.clientLookups.take(client)) || !this.lookupBucket.take()) {
        throw new RelayError(429, 'too many new channels at once; try again shortly')
      }
      lookup = this.lookUp(channel, signer).finally(() => this.lookups.delete(lookupKey))
      this.lookups.set(lookupKey, lookup)
    }
    const st = await lookup
    if (signer !== st.commitmentKey) throw notYours()
    return st
  }

  /** `authorize` for the channel a job belongs to. */
  async authorizeJob(jobId: string, signer: string | null): Promise<{ job: RelayJob; st: ChannelState }> {
    const job = this.jobs.get(jobId)
    if (!job) throw new RelayError(404, 'unknown job')
    return { job, st: await this.authorize(job.channel, signer) }
  }

  private rememberFailure(channel: string, status: number, message: string, ttlMs: number): RelayError {
    if (this.failedLookups.size >= 1000) this.failedLookups.delete(this.failedLookups.keys().next().value!)
    this.failedLookups.set(channel, { until: Date.now() + ttlMs, status, message })
    return new RelayError(status, message)
  }

  private async lookUp(channel: string, signer: string): Promise<ChannelState> {
    let cfg: ChainChannel
    try {
      cfg = await withTimeout(this.chain.readChannel(channel), this.chainTimeoutMs, 'reading the channel')
    } catch (e) {
      if (e instanceof ChannelNotFoundError) throw this.rememberFailure(channel, 404, 'there is no such channel on chain', 5_000)
      this.log(`could not read channel ${channel}: ${errText(e)}`)
      throw this.rememberFailure(channel, 502, 'the channel could not be read from the chain; try again shortly', 5_000)
    }
    const loaded = this.channels.get(channel) // another signer's lookup may have finished first
    if (loaded) {
      if (loaded.commitmentKey !== signer) throw new RelayError(401, 'request must be signed by the channel key')
      return loaded
    }
    if (cfg.commitmentKey !== signer) {
      if (this.refusedKeys.size >= 1000) this.refusedKeys.delete(this.refusedKeys.keys().next().value!)
      this.refusedKeys.set(channel, cfg.commitmentKey)
      throw new RelayError(401, 'request must be signed by the channel key')
    }
    const refuse = (message: string) => this.rememberFailure(channel, 400, message, 15_000)
    if (cfg.wasmHash !== this.channelWasmHash) throw refuse('contract is not a payment channel this market uses (unknown code)')
    if (cfg.to !== this.key.publicKey()) throw refuse('channel does not pay this relay')
    if (cfg.token !== this.token) throw refuse('channel is not in the token this relay takes')
    if (cfg.refundWaitingPeriod < this.minRefundWait) {
      throw refuse(`channel refund wait is ${cfg.refundWaitingPeriod} ledgers; this relay needs at least ${this.minRefundWait}`)
    }
    if (cfg.deposited <= 0n) throw refuse('channel holds no money')
    const st: ChannelState = {
      channel,
      commitmentKey: cfg.commitmentKey,
      deposited: cfg.deposited,
      withdrawn: cfg.withdrawn,
      balance: 0n,
      checkedAt: 0,
      extendedAt: 0,
      cumulative: cfg.withdrawn,
      receipts: [],
      savedReceipts: 0,
      newDues: [],
      lastUsedAt: Date.now(),
      seenAt: Date.now(),
      failures: newFailures(),
    }
    // A channel that is closing is accepted too: it gets no jobs, but its agent can
    // hand back receipts this relay has lost and have them anchored.
    this.applyView(st, cfg)
    this.channels.set(channel, st)
    this.refusedKeys.delete(channel)
    this.failedLookups.delete(channel)
    this.log(`channel ${channel} accepted: ${cfg.deposited} stroops deposited`)
    return st
  }

  /** One chain read at a time per channel, never longer than `chainTimeoutMs`. */
  private readChain(st: ChannelState): Promise<ChainChannel> {
    st.reading ??= withTimeout(this.chain.readChannel(st.channel), this.chainTimeoutMs, 'reading the channel').finally(() => {
      st.reading = undefined
    })
    return st.reading
  }

  /**
   * Re-read the channel from the chain (if the last read is older than
   * `channelCheckMs`, or always with `force`). The read happens outside the
   * channel's lock, so a slow RPC never holds up payments; only the update
   * takes the lock. Must not be called while holding the channel's lock.
   */
  private async refresh(st: ChannelState, force = false): Promise<void> {
    if (st.closed) return
    if (!force && Date.now() - st.checkedAt < this.channelCheckMs) return
    let cfg: ChainChannel
    try {
      cfg = await this.readChain(st)
    } catch (e) {
      this.log(`  could not read ${st.channel} from the chain: ${errText(e)}`)
      if (Date.now() - st.checkedAt > this.channelMaxStaleMs) throw new RelayError(503, 'the channel cannot be checked on chain right now; try again shortly')
      return // go on with the last view
    }
    await this.withLock(st.channel, async () => this.applyView(st, cfg))
  }

  /**
   * Take in what the chain says (under the channel's lock). Picks up top-ups
   * and, if the payer has started a close, settles the latest voucher at once
   * so the payer's refund cannot take money the relay has already paid out.
   */
  private applyView(st: ChannelState, cfg: ChainChannel): void {
    st.checkedAt = Date.now()
    if (st.closed) return
    if (cfg.deposited > st.deposited) st.deposited = cfg.deposited
    if (cfg.withdrawn > st.withdrawn) st.withdrawn = cfg.withdrawn
    st.balance = cfg.deposited - cfg.withdrawn
    st.lifeLeft = cfg.liveUntilLedger !== undefined && cfg.latestLedger !== undefined ? cfg.liveUntilLedger - cfg.latestLedger : undefined
    if (st.withdrawn > st.cumulative && !this.activeJob(st)) {
      // The channel has paid out more than the relay remembers: its records are older than that payout.
      st.cumulative = st.withdrawn
      st.sig = undefined
    }
    if (cfg.closeEffectiveAtLedger === undefined) return
    if (!st.closing) this.log(`channel ${st.channel}: the payer started a close; settling and taking no more vouchers`)
    st.closing = true
    if (closeIsEffective(cfg)) st.closeEffective = true
    this.settle(st, true).catch(() => undefined) // logged where it is sent, and tried again at the next read
  }

  /** What the relay holds a voucher for and has not collected yet. */
  private uncollected(st: ChannelState): bigint {
    return st.sig && !st.closed && st.cumulative > st.withdrawn ? st.cumulative - st.withdrawn : 0n
  }

  /** The payer closed the channel and took back money the relay held a voucher for. */
  private isLost(st: ChannelState): boolean {
    return !!st.closeEffective && st.balance < this.uncollected(st)
  }

  /**
   * Withdraw everything the relay holds a voucher for, without closing the
   * channel. `urgent` goes ahead of host payouts. Works on the voucher held at
   * the time of the call, so call it when that one counts (not in the middle of
   * a payment).
   */
  private settle(st: ChannelState, urgent: boolean): Promise<void> {
    if (st.settling) return st.settling.done
    if (!st.sig || this.uncollected(st) === 0n || this.isLost(st)) return Promise.resolve()
    const amount = st.cumulative
    const sig = st.sig
    const done = this.onChain(`settle channel ${st.channel} at ${amount}`, () => this.chain.settleChannel(st.channel, amount, sig), urgent)
      .then(() => {
        if (amount > st.withdrawn) st.withdrawn = amount
      })
      .finally(() => {
        st.settling = undefined
      })
    st.settling = { amount, done }
    return done
  }

  // ── Background checks ──────────────────────────────────────────────────────

  /**
   * Look after every open channel: see `sweep`. Returns a stop function. Run
   * this for as long as the relay holds vouchers it has not redeemed.
   */
  watch(intervalMs = 30_000): () => void {
    const run = () => void this.sweep().catch((e) => this.log(`sweep failed: ${errText(e)}`))
    const t = setInterval(run, intervalMs)
    t.unref()
    return () => clearInterval(t)
  }

  /**
   * Check the open channels on chain and settle any the payer is closing; end
   * jobs whose host has gone away; collect from, close and forget channels that
   * have been idle; and retry payouts. Works on `sweepConcurrency` channels at
   * a time, and does not wait long for any one of them.
   */
  async sweep(): Promise<void> {
    if (this.sweeping) return // the last sweep is still going
    this.sweeping = true
    try {
      const all = [...this.channels.values()]
      let next = 0
      const worker = async () => {
        while (next < all.length) {
          const st = all[next++]
          if (st.sweeping) continue
          st.sweeping = true
          const check = this.sweepOne(st).finally(() => {
            st.sweeping = false
          })
          await withTimeout(check, 3 * this.chainTimeoutMs, 'it').catch((e) => this.log(`  check of ${st.channel} failed: ${errText(e)}`))
        }
      }
      await Promise.all(Array.from({ length: Math.min(this.sweepConcurrency, all.length) }, worker))
    } finally {
      this.sweeping = false
    }
    // After the flag is cleared: a long line of payouts must not hold up the next look for closes.
    await this.payouts.retry()
  }

  private async sweepOne(st: ChannelState): Promise<void> {
    const atStake = this.activeJob(st) !== undefined || this.uncollected(st) > 0n || st.closing
    if (!st.closed && (atStake || Date.now() - st.checkedAt >= QUIET_CHECK_MS)) {
      await this.refresh(st, true).catch(() => undefined) // logged there; the rest does not need the chain
    }
    await this.withLock(st.channel, async () => {
      const job = this.activeJob(st)
      if (job?.state === 'running') await this.checkHost(job, st)
      else if (job?.state === 'pending' && !job.starting && Date.now() - job.wonAt! >= this.pendingTimeoutMs) this.dropJob(job, 'never paid')
      if (st.unsaved) await this.save(st)
      if (st.job?.endedAt !== undefined && Date.now() - st.job.endedAt >= KEEP_ENDED_JOB_MS) {
        this.jobs.delete(st.job.jobId)
        st.job = undefined
      }
      if (this.canForget(st)) await this.forget(st)
      else this.upkeep(st)
    })
  }

  /** Start whatever chain work an idle channel needs, without holding up the sweep. */
  private upkeep(st: ChannelState): void {
    if (st.closed || st.busy || this.activeJob(st)) return
    const idle = Date.now() - st.lastUsedAt
    if (this.closeIdleMs > 0 && idle >= this.closeIdleMs && st.sig) {
      st.closeWanted = true
      st.closing = true // no new job may slip in before the close is sent
    }
    // Closed on chain, but not by this relay as far as it knows. If it lost its records, the agent
    // may be handing receipts back right now, so wait for a quiet minute before anchoring them.
    const closedElsewhere = st.closeEffective && st.receipts.length > 0 && Date.now() - st.seenAt >= MINUTE
    let work: (() => Promise<unknown>) | undefined
    if (st.closeWanted || st.closeTx || closedElsewhere) {
      work = () => this.withLock(st.channel, async () => (this.activeJob(st) ? undefined : this.windUp(st)))
    } else if (this.settleIdleMs > 0 && idle >= this.settleIdleMs && this.uncollected(st) > 0n) {
      work = () => this.settle(st, false)
    } else if ((st.lifeLeft ?? Infinity) < LOW_LIFE_LEDGERS && (st.sig || st.receipts.length > 0) && Date.now() - st.extendedAt >= EXTEND_EVERY_MS) {
      st.extendedAt = Date.now()
      work = () => this.onChain(`keep channel ${st.channel} from expiring`, () => this.chain.extendChannel(st.channel, this.channelWasmHash))
    }
    if (!work) return
    st.busy = true
    work()
      .catch(() => undefined) // logged where it is sent; the next sweep tries again
      .finally(() => {
        st.busy = false
      })
  }

  /** Nothing is lost by dropping this channel: it holds nothing, or everything about it is done and on chain. */
  private canForget(st: ChannelState): boolean {
    if (st.busy || st.settling || st.unsaved || st.newDues.length > 0 || this.activeJob(st)) return false
    if (st.closed) return Date.now() - (st.closedAt ?? 0) >= KEEP_CLOSED_MS
    return !st.sig && st.receipts.length === 0 && Date.now() - st.seenAt >= FORGET_QUIET_MS
  }

  private async forget(st: ChannelState): Promise<void> {
    this.channels.delete(st.channel)
    if (st.job) this.jobs.delete(st.job.jobId)
    await this.store?.forgetChannel(st.channel)
  }

  /** Run `fn` after everything queued on `key`; the entry is dropped once nothing waits on it. */
  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(key, tail)
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key)
    })
    return next
  }

  private sendTx<T extends { hash: string }>(label: string, fn: () => Promise<T>, urgent: boolean): Promise<T> {
    const run = this.txq.run(async () => {
      const sent = await fn()
      this.txs.push({ label, hash: sent.hash })
      if (this.txs.length > KEEP_TXS) this.txs.shift()
      this.log(`  ✓ ${label}\n    ${txLink(sent.hash)}`)
      return sent
    }, urgent)
    run.catch((e) => this.log(`  tx ${label} failed: ${errText(e)}`))
    return run
  }

  private async onChain(label: string, fn: () => Promise<string>, urgent = false): Promise<string> {
    return (await this.sendTx(label, async () => ({ hash: await fn() }), urgent)).hash
  }

  // ── Jobs ───────────────────────────────────────────────────────────────────

  private isEnded(job: RelayJob): boolean {
    return job.state === 'done' || job.state === 'stopped' || job.state === 'failed'
  }

  /** The channel's job, if it has not ended. */
  private activeJob(st: ChannelState): RelayJob | undefined {
    return st.job && !this.isEnded(st.job) ? st.job : undefined
  }

  /**
   * Only jobs that are paid for hold a slot. Making a job is free, so if that
   * were enough, a few channels could keep everyone else out without paying.
   * Auctions have a limit of their own, for the same reason.
   */
  private refuseIfFull(job: Pick<RelayJob, 'client' | 'state'>): void {
    let running = 0
    let auctions = 0
    let mine = 0
    for (const j of this.jobs.values()) {
      const holds = j.state === 'running' || j.starting
      const bidding = j.state === 'bidding' && job.state === 'bidding'
      if (j === job || !(holds || bidding)) continue
      if (bidding) auctions++
      else running++
      if (job.client !== undefined && j.client === job.client) mine++
    }
    // One visitor cannot hold every slot: each address gets one job at a time.
    if (mine >= 1) throw new RelayError(429, 'you already have a job running here; wait for it to end')
    if (running >= this.maxActiveJobs) throw new RelayError(503, 'too many jobs are running, try again in a minute')
    if (auctions >= this.maxAuctions) throw new RelayError(503, 'too many auctions are on, try again in a minute')
  }

  /** What is wrong with an order, or its parts in the form they are used here. */
  private readOrder(order: Omit<JobOrder, 'channel'>): Pick<RelayJob, 'spec' | 'salt' | 'jobHash' | 'maxPrice' | 'maxSeconds'> {
    const { spec, salt, maxPricePerSec, maxSeconds } = order
    const problem = validateJob(spec)
    if (problem) throw new RelayError(400, problem)
    if (!isSalt(salt)) throw new RelayError(400, 'salt must be 32 bytes as hex')
    if (typeof maxPricePerSec !== 'string' || !/^[1-9]\d{0,17}$/.test(maxPricePerSec)) throw new RelayError(400, 'maxPricePerSec must be stroops as a decimal string')
    if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > this.maxJobSeconds) {
      throw new RelayError(400, `maxSeconds must be from 1 to ${this.maxJobSeconds}`)
    }
    return { spec, salt, jobHash: jobHash(spec, salt), maxPrice: BigInt(maxPricePerSec), maxSeconds }
  }

  /**
   * Put a job up for auction. This returns at once, and the job's status shows
   * when a host has won it. It starts with the first voucher after that.
   */
  async createJob(channel: string, signer: string | null, order: Omit<JobOrder, 'channel'>, client?: string): Promise<JobStatus> {
    const wanted = this.readOrder(order)
    const st = await this.authorize(channel, signer, client)
    if (st.closed) throw new RelayError(400, 'channel is closed')
    await this.refresh(st)
    if (this.hosts.online === 0) throw new RelayError(503, 'no host is online')
    const tooLow = () => st.cumulative + wanted.maxPrice > st.deposited
    if (tooLow()) await this.refresh(st, true) // the payer may just have topped it up
    return this.withLock(channel, async () => {
      if (this.stopping) throw new RelayError(503, 'the relay is restarting, try again in a minute')
      if (st.closed) throw new RelayError(400, 'channel is closed')
      if (st.closing) throw new RelayError(400, 'channel is closing')
      await this.updateJob(st)
      const same = this.activeJob(st)
      if (same?.jobHash === wanted.jobHash) return this.status(same, st) // asked for again, because the answer got lost
      this.refuseIfBusy(st)
      if (st.unsaved) await this.save(st)
      if (st.unsaved) throw new RelayError(503, 'the relay cannot save its records right now, try again later')
      if (tooLow()) throw new RelayError(402, 'channel balance is too low for one second at that price')
      if (!st.failures.has()) throw new RelayError(429, 'too many jobs came to nothing on this channel, try again in a moment')
      this.refuseIfFull({ client, state: 'bidding' })
      // The channel's last job makes room for the new one; its receipt stays with the channel.
      if (st.job) {
        this.dropJob(st.job, 'never paid')
        this.jobs.delete(st.job.jobId)
      }
      const job: RelayJob = {
        ...wanted,
        jobId: randomUUID(),
        channel,
        cumulativeAtStart: st.cumulative,
        sigAtStart: st.sig,
        paidSeconds: 0,
        state: 'bidding',
        client,
      }
      this.jobs.set(job.jobId, job)
      st.job = job
      void this.findHost(job, st)
      return this.status(job, st)
    })
  }

  /** Hold a job's auction, and have the job wait for its first voucher once a host has won. */
  private async findHost(job: RelayJob, st: ChannelState): Promise<void> {
    let problem: string | undefined
    try {
      const terms = { kind: job.spec!.kind, job: job.jobHash, maxPrice: job.maxPrice, maxSeconds: job.maxSeconds }
      const { winner, price } = await this.auctions.hold(terms, (id) => (job.auction = id))
      const host = winner === undefined ? undefined : await this.hosts.byId(winner)
      const hostUrl = host && this.hosts.where(host.hostKey)
      if (hostUrl) job.won = { host, hostUrl, price: price! }
      else if (winner === undefined) problem = 'no host offered to do it for that price'
      else {
        problem = 'the host that won cannot be reached'
        this.nothingToPay(job.auction!, winner)
      }
    } catch (e) {
      this.log(`the auction for job ${job.jobId} did not go through: ${errText(e)}`)
      problem = 'the auction did not go through'
    }
    await this.withLock(st.channel, async () => {
      job.state = 'pending'
      job.wonAt = Date.now()
      if (problem) this.dropJob(job, problem)
    })
  }

  /** Finish an auction whose job never ran. If the host has confirmed it owes nothing; if it never does, it forfeits its stake. */
  private nothingToPay(auction: number, hostId: number): void {
    this.payouts.start({ v: 1, auction, hostId, seconds: 0, tries: 0 })
  }

  /** A job on this channel is running, or its auction is. */
  private refuseIfBusy(st: ChannelState): void {
    const state = this.activeJob(st)?.state
    if (state === 'running') throw new RelayError(409, 'a job is running on this channel')
    if (state === 'bidding') throw new RelayError(409, 'an auction is on for this channel')
  }

  private isSignedBy(st: ChannelState, amount: bigint, sig: Buffer): boolean {
    return verifyCommitment(st.commitmentKey, st.channel, amount, sig, this.passphrase)
  }

  /**
   * Accept the next one-second voucher for a job. The voucher only counts
   * once the host has taken the second: if the host cannot be reached, or the
   * job had already ended there, the relay goes back to the previous voucher
   * and the agent is not charged. Sending the same voucher again (because the
   * answer got lost) returns the job's status and charges nothing.
   *
   * A payment never waits on the chain unless the relay's view of the channel
   * is older than `channelMaxStaleMs`: a stale view is refreshed in the
   * background, and the payer's close is caught by that refresh.
   */
  async pay(jobId: string, signer: string | null, amount: bigint, sig: Buffer): Promise<JobStatus> {
    const { job, st } = await this.authorizeJob(jobId, signer)
    const age = Date.now() - st.checkedAt
    // Wait for the chain only when the view is too old to use, or when the voucher is past the
    // known deposit: the payer may just have topped up. That is looked up once a second at most.
    if (age > this.channelMaxStaleMs || (amount > st.deposited && age >= Math.min(1000, this.channelCheckMs))) await this.refresh(st, true)
    else if (age >= this.channelCheckMs) void this.refresh(st).catch(() => undefined) // logged there
    return this.withLock(st.channel, async () => {
      if (this.isEnded(job)) return this.status(job, st)
      if (!job.won) throw new RelayError(409, 'the auction for this job is still on')
      if (job.paidSeconds > 0 && amount === st.cumulative && this.isSignedBy(st, amount, sig)) return this.status(job, st)
      if (st.closing) throw new RelayError(409, 'channel is closing; no more vouchers are taken')
      if (this.stopping) throw new RelayError(402, 'the relay is restarting and takes no more seconds')
      if (Date.now() - st.checkedAt > this.channelMaxStaleMs) throw new RelayError(503, 'the channel cannot be checked on chain right now; try again shortly')
      if (job.paidSeconds >= job.maxSeconds) throw new RelayError(402, `this job was auctioned for at most ${job.maxSeconds} seconds`)
      const expected = st.cumulative + job.won.price
      if (amount !== expected) throw new RelayError(400, `voucher must be for cumulative ${expected}`)
      if (amount > st.deposited) throw new RelayError(402, 'channel balance is too low for another second')
      if (!this.isSignedBy(st, amount, sig)) throw new RelayError(401, 'voucher signature does not match the channel key')
      if (job.state === 'pending') this.refuseIfFull(job)

      const before = { cumulative: st.cumulative, sig: st.sig, paidSeconds: job.paidSeconds }
      const rollback = () => {
        st.cumulative = before.cumulative
        st.sig = before.sig
        job.paidSeconds = before.paidSeconds
      }
      st.cumulative = amount
      st.sig = Buffer.from(sig)
      job.paidSeconds += 1
      let view: Record<string, unknown>
      try {
        view = job.state === 'pending' ? await this.startOnHost(job) : await this.callHost(job, 'POST', `/jobs/${job.jobId}/pay`, { paidSeconds: job.paidSeconds })
      } catch (e) {
        rollback()
        if (job.state === 'pending') this.dropJob(job, `host did not start the job: ${errText(e)}`)
        else if (hostForgot(e)) {
          await this.endJob(job, st, 'failed', 'the host no longer has this job')
          return this.status(job, st)
        }
        throw e
      }
      // The host only extends a job that is still running. If it did not take
      // this second, the agent does not pay for it.
      if (!(Number(view.paidSeconds) >= job.paidSeconds)) rollback()
      else {
        st.lastUsedAt = Date.now()
        await this.save(st) // before the answer: from here on the voucher counts
      }
      await this.apply(job, st, view)
      return this.status(job, st)
    })
  }

  private callHost(job: RelayJob, method: 'GET' | 'POST', path: string, data?: unknown): Promise<Record<string, unknown>> {
    return this.hosts.call(job.won!.host, job.won!.hostUrl, method, path, data)
  }

  private async startOnHost(job: RelayJob): Promise<Record<string, unknown>> {
    job.starting = true
    try {
      const view = await this.callHost(job, 'POST', '/jobs', { jobId: job.jobId, auction: job.auction, spec: job.spec, salt: job.salt, paidSeconds: job.paidSeconds })
      job.state = 'running'
      job.startedAt = Date.now()
      job.spec = undefined
      return view
    } catch (e) {
      if (!(e instanceof HostCallError && e.hostStatus !== undefined)) this.hosts.drop(job.won!.host.hostKey) // it did not answer at all
      throw e
    } finally {
      job.starting = false
    }
  }

  async poll(jobId: string, signer: string | null): Promise<JobStatus> {
    const { job, st } = await this.authorizeJob(jobId, signer)
    return this.withLock(st.channel, async () => {
      if (job.state === 'running') await this.checkHost(job, st)
      return this.status(job, st)
    })
  }

  private paidUntil(job: RelayJob): number {
    return (job.startedAt ?? Date.now()) + job.paidSeconds * 1000
  }

  /** Paid time ran out more than `hostDeadAfterMs` ago. */
  private overdue(job: RelayJob): boolean {
    return Date.now() > this.paidUntil(job) + this.hostDeadAfterMs
  }

  /**
   * Ask the host how a running job is doing. Once the job's paid time ran
   * out more than `hostDeadAfterMs` ago, the job is ended whatever the host
   * says (or if it says nothing), so one broken host cannot hold the channel.
   * The host is not paid for a job it did not end itself.
   */
  private async checkHost(job: RelayJob, st: ChannelState): Promise<void> {
    let view: Record<string, unknown>
    try {
      view = await this.callHost(job, 'GET', `/jobs/${job.jobId}`)
    } catch (e) {
      if (hostForgot(e)) await this.endJob(job, st, 'failed', 'the host no longer has this job')
      else if (this.overdue(job)) await this.endJob(job, st, 'failed', `host stopped answering: ${errText(e)}`)
      return
    }
    await this.apply(job, st, view)
    if (job.state === 'running' && this.overdue(job)) await this.endJob(job, st, 'failed', 'host did not stop the job after payment ended')
  }

  private endJob(job: RelayJob, st: ChannelState, state: 'failed' | 'stopped', reason: string): Promise<void> {
    job.state = state
    job.stopReason = reason
    return this.finalize(job, st)
  }

  /** End a job that never ran: nothing was charged, so there is no receipt. Leaves any other job alone. */
  private dropJob(job: RelayJob, reason: string): void {
    if (job.state !== 'pending') return
    this.channels.get(job.channel)?.failures.take()
    if (job.won) this.nothingToPay(job.auction!, job.won.host.id)
    job.state = 'failed'
    job.stopReason = reason
    job.endedAt = Date.now()
    job.spec = undefined
  }

  /** Check a running job with its host, in case it has finished or been stopped. */
  private async updateJob(st: ChannelState): Promise<void> {
    const job = this.activeJob(st)
    if (job?.state === 'running') await this.checkHost(job, st)
  }

  private async apply(job: RelayJob, st: ChannelState, view: Record<string, unknown>): Promise<void> {
    const state = view.state as string
    if (state === 'running') return
    if (state === 'done') {
      const rh = String(view.resultHash)
      let ok = false
      try {
        ok =
          view.output !== undefined &&
          rh === resultHash(view.output) &&
          Keypair.fromPublicKey(job.won!.host.hostKey).verify(hostResultDigest(job.jobId, job.jobHash, rh), Buffer.from(String(view.sig), 'base64'))
      } catch {
        ok = false
      }
      if (ok) {
        job.state = 'done'
        job.output = view.output
        job.resultHash = rh
      } else {
        job.state = 'failed'
        job.stopReason = 'host result signature did not check out'
      }
    } else if (state === 'stopped' && Date.now() + STOP_TOLERANCE_MS < this.paidUntil(job)) {
      // A host stops a job only once its paid time has run out. One that says "stopped" before
      // then has not done the work it was paid for, so the job counts as failed and costs nothing.
      job.state = 'failed'
      job.stopReason = 'host said it stopped before the paid time ran out'
    } else if (state === 'stopped') {
      job.state = 'stopped'
      job.stopReason = 'payment stopped (budget reached or agent stopped paying)'
    } else {
      job.state = 'failed'
      job.stopReason = hostText(view.error, 'host failed')
    }
    await this.finalize(job, st)
  }

  /**
   * Settle up for a job that ended: sign its receipt and, if the host earned
   * it, pay the host.
   *
   * A failed job (no result, a result whose signature does not check out, or a
   * host that stopped answering or never stopped) costs the agent nothing and
   * earns the host nothing. The relay goes back to the voucher from before the
   * job, and the agent signs the same amounts again for its next one.
   */
  private async finalize(job: RelayJob, st: ChannelState): Promise<void> {
    const outcome = job.state as 'done' | 'stopped' | 'failed'
    const { price, host } = job.won!
    job.endedAt = Date.now()
    if (outcome === 'failed') {
      st.failures.take()
      // If the payer started a close during the job, the relay has collected already, and that cannot be undone.
      let back = job.cumulativeAtStart
      for (const collected of [st.withdrawn, st.settling?.amount ?? 0n]) if (collected > back) back = collected
      if (back < st.cumulative) {
        st.cumulative = back
        st.sig = back === job.cumulativeAtStart ? job.sigAtStart : undefined
      }
      job.paidSeconds = Number((st.cumulative - job.cumulativeAtStart) / price)
    }
    const amount = st.cumulative - job.cumulativeAtStart
    const receipt = signReceipt(this.key, {
      v: 1,
      channel: job.channel,
      job: job.jobId,
      auction: job.auction!,
      hostId: host.id,
      seconds: job.paidSeconds,
      pricePerSec: price.toString(),
      amount: amount.toString(),
      cumulative: st.cumulative.toString(),
      startedAt: Math.floor((job.startedAt ?? job.endedAt) / 1000),
      endedAt: Math.floor(job.endedAt / 1000),
      jobHash: job.jobHash,
      resultHash: job.resultHash ?? resultHash(null),
      outcome,
    })
    job.receipt = receipt
    this.log(`job ${job.jobId} ${job.state} on host ${host.id}: ${job.paidSeconds}s, ${amount} stroops`)
    // Only what was charged is kept and anchored. The agent gets the receipt either way.
    if (amount > 0n) st.receipts.push(receipt)
    st.newDues.push({ v: 1, auction: job.auction!, hostId: host.id, seconds: outcome === 'failed' ? 0 : job.paidSeconds, tries: 0 })
    st.lastUsedAt = Date.now()
    await this.save(st)
  }

  private status(job: RelayJob, st: ChannelState): JobStatus {
    const paidUntil = this.paidUntil(job)
    return {
      jobId: job.jobId,
      state: job.state,
      auction: job.auction,
      hostId: job.won?.host.id,
      pricePerSec: job.won?.price.toString(),
      paidSeconds: job.paidSeconds,
      cumulative: st.cumulative.toString(),
      receipts: st.receipts.length,
      payDueInMs: job.startedAt === undefined ? 0 : paidUntil - Date.now(),
      output: job.output,
      resultHash: job.resultHash,
      stopReason: job.stopReason,
      receipt: job.receipt,
    }
  }

  // ── Picking up and closing ─────────────────────────────────────────────────

  /** The receipts of the jobs this channel was charged for. */
  receipts(st: ChannelState): SignedReceipt[] {
    return st.receipts
  }

  /** What the relay holds for a channel, so a restarted agent can pick up where it left off. */
  summary(st: ChannelState) {
    return {
      channel: st.channel,
      cumulative: st.cumulative.toString(),
      sig: st.sig ? st.sig.toString('base64') : null,
      deposited: st.deposited.toString(),
      receipts: st.receipts.length,
      closing: !!st.closing,
      closed: st.closed ?? null,
    }
  }

  /**
   * An agent hands back receipts this relay signed and has since lost, with a
   * voucher for the last one's running total. That lets the relay collect what
   * it was owed, and anchor a root that covers every receipt the agent has.
   *
   * `have` is how many receipts the agent believes the relay holds, so that two
   * hand-backs at once cannot mix. The new ones must follow on from those.
   */
  async restore(
    channel: string,
    signer: string | null,
    data: { have: unknown; receipts: unknown; amount: bigint; sig: Buffer },
    client?: string,
  ) {
    const st = await this.authorize(channel, signer, client)
    const { have, receipts, amount, sig } = data
    if (!Array.isArray(receipts) || receipts.length === 0 || receipts.length > RESTORE_BATCH) {
      throw new RelayError(400, `send 1 to ${RESTORE_BATCH} receipts at a time`)
    }
    if (amount > st.deposited) await this.refresh(st, true)
    return this.withLock(channel, async () => {
      if (st.closed) throw new RelayError(409, 'channel is closed')
      await this.updateJob(st)
      this.refuseIfBusy(st)
      const job = this.activeJob(st)
      if (have !== st.receipts.length) throw new RelayError(409, `the relay holds ${st.receipts.length} receipts for this channel`)
      let last = st.receipts.at(-1)?.receipt.cumulative
      receipts.forEach((r: unknown, i) => {
        const problem = receiptProblem(r)
        if (problem) throw new RelayError(400, `receipt ${i + 1}: ${problem}`)
        const signed = r as SignedReceipt
        const { receipt } = signed
        if (receipt.channel !== channel || !verifyReceipt(signed, this.key.publicKey())) throw new RelayError(400, `receipt ${i + 1} is not one this relay signed for this channel`)
        const from = BigInt(receipt.cumulative) - BigInt(receipt.amount)
        if (receipt.amount === '0' || from < 0n || (last !== undefined && from !== BigInt(last))) {
          throw new RelayError(400, `receipt ${i + 1} does not follow on from the one before`)
        }
        last = receipt.cumulative
      })
      if (amount !== BigInt(last!)) throw new RelayError(400, `the voucher must be for cumulative ${last}`)
      if (amount > st.deposited) throw new RelayError(400, 'the voucher is for more than the channel holds')
      if (!this.isSignedBy(st, amount, sig)) throw new RelayError(401, 'voucher signature does not match the channel key')
      if (job) this.dropJob(job, 'never paid') // it was counted from the total before this
      // Only plain copies of the known fields are kept, not whatever else the request held.
      st.receipts.push(...(receipts as SignedReceipt[]).map((s) => ({ receipt: s.receipt, signer: s.signer, sig: s.sig })))
      if (amount >= st.cumulative) {
        st.cumulative = amount
        st.sig = Buffer.from(sig)
      }
      st.lastUsedAt = Date.now()
      this.log(`channel ${channel}: took back ${receipts.length} receipts, now at ${st.cumulative} stroops`)
      await this.save(st)
      return this.summary(st)
    })
  }

  /**
   * Close the channel at the last voucher, so the rest goes back to its payer,
   * and anchor the receipts root on chain.
   *
   * The contract closes only on a voucher. If the relay holds none (nothing was
   * ever charged, or it has lost it), the agent must send one for the channel's
   * current total, which may be 0. Asking again is safe, and after a failure the
   * relay also keeps trying by itself.
   *
   * `receipts` is how many of them the agent expects to be anchored. A relay
   * that lost some must get them back first (see `restore`).
   */
  async close(
    channel: string,
    signer: string | null,
    { voucher, receipts, client }: { voucher?: { amount: bigint; sig: Buffer }; receipts?: number; client?: string } = {},
  ): Promise<ClosedChannel> {
    const st = await this.authorize(channel, signer, client)
    await this.refresh(st, true)
    return this.withLock(channel, async () => {
      if (st.closed) return st.closed
      await this.updateJob(st)
      this.refuseIfBusy(st)
      const job = this.activeJob(st)
      if (receipts !== undefined && receipts !== st.receipts.length) throw new RelayError(409, `the relay holds ${st.receipts.length} receipts for this channel, not ${receipts}`)
      if (voucher) {
        if (voucher.amount !== st.cumulative) throw new RelayError(409, `the closing voucher must be for cumulative ${st.cumulative}`)
        if (!this.isSignedBy(st, voucher.amount, voucher.sig)) throw new RelayError(401, 'voucher signature does not match the channel key')
        st.sig = Buffer.from(voucher.sig)
      }
      if (!st.sig && !st.closeEffective) {
        throw new RelayError(400, `the relay holds no voucher for this channel: send one for cumulative ${st.cumulative} to close it`)
      }
      if (job) this.dropJob(job, 'never paid')
      st.closeWanted = true
      try {
        return await this.windUp(st)
      } catch (e) {
        this.log(`  closing ${channel} did not go through: ${errText(e)}`)
        throw new RelayError(502, 'closing the channel on chain did not go through yet; the relay keeps trying, and asking again is safe')
      }
    })
  }

  /** Close the channel on chain, unless that is done, and anchor its receipts. Under the channel's lock, with no job running. */
  private async windUp(st: ChannelState): Promise<ClosedChannel> {
    if (st.closed) return st.closed
    st.closing = true
    if (this.isLost(st)) {
      this.log(`channel ${st.channel}: the payer took the balance back before the relay collected; ${this.uncollected(st)} stroops are lost`)
    } else if (!st.closeTx && st.sig && !(st.closeEffective && this.uncollected(st) === 0n)) {
      const amount = st.cumulative
      const sig = st.sig
      st.closeTx = await this.onChain(`close channel ${st.channel}`, () => this.chain.closeChannel(st.channel, amount, sig), true)
      if (amount > st.withdrawn) st.withdrawn = amount
      await this.save(st) // a retry now only anchors
    }
    const anchored = await this.anchor(st)
    st.closed = { closeTx: st.closeTx, ...anchored }
    st.closedAt = Date.now()
    await this.save(st)
    return st.closed
  }

  /** Anchor the root of the channel's receipts, unless the chain has it already. */
  private async anchor(st: ChannelState): Promise<Omit<ClosedChannel, 'closeTx'>> {
    const root = receiptsRoot(st.receipts.map((r) => r.receipt))
    const count = st.receipts.length
    const total = st.receipts.reduce((a, r) => a + BigInt(r.receipt.amount), 0n)
    const there = await withTimeout(this.chain.readAnchor(st.channel), this.chainTimeoutMs, 'reading the anchor')
    if (there && (there.count > count || there.total > total)) {
      // This relay closed the channel before and has forgotten it since. What it anchored then stands.
      return { root: there.root.toString('hex'), count: there.count, total: there.total.toString() }
    }
    const done = count === 0 || (there?.count === count && there.root.equals(root))
    const anchorTx = done ? undefined : await this.onChain(`anchor ${count} receipts for ${st.channel}`, () => this.chain.anchorReceipts(st.channel, root, count, total), true)
    return { anchorTx, root: root.toString('hex'), count, total: total.toString() }
  }

  /**
   * Stop in an orderly way: take no new jobs or vouchers, wait for running
   * jobs to end (they do, a few seconds after payment stops) and send what is
   * due to hosts. With `settle`, also collect every voucher, for a relay that
   * keeps no state on disk. Keep answering requests meanwhile, so agents get
   * their results. Returns after at most `timeoutMs` with what is left undone.
   */
  async shutdown(opts: { settle: boolean; timeoutMs: number }): Promise<{ jobs: number; uncollected: bigint; payouts: number }> {
    this.stopping = true
    const deadline = Date.now() + opts.timeoutMs
    const pause = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, Math.min(ms, deadline - Date.now()))))
    const running = () => [...this.channels.values()].filter((st) => this.activeJob(st)?.state === 'running')
    const agentsWaiting = running().length > 0
    while (running().length > 0 && Date.now() < deadline) {
      await Promise.race([Promise.all(running().map((st) => this.withLock(st.channel, () => this.updateJob(st)))), pause(Infinity)]).catch(() => undefined)
      if (running().length > 0) await pause(250)
    }
    const owing = () => [...this.channels.values()].filter((st) => this.uncollected(st) > 0n)
    if (opts.settle) {
      // The largest first, in case there is no time for all of them.
      const order = owing().sort((a, b) => (this.uncollected(a) > this.uncollected(b) ? -1 : 1))
      for (const st of order) this.settle(st, true).catch(() => undefined)
    }
    void this.payouts.retry()
    // Agents ask for their results a few times a second: leave them the time to.
    await Promise.all([Promise.race([this.txq.idle(), pause(Infinity)]), pause(agentsWaiting ? 1500 : 0)])
    return { jobs: running().length, uncollected: owing().reduce((a, st) => a + this.uncollected(st), 0n), payouts: this.payouts.open }
  }

  /** The channel's state, if the relay has accepted it (for tests and operators). */
  channelView(channel: string) {
    const st = this.channels.get(channel)
    return st && { cumulative: st.cumulative, withdrawn: st.withdrawn, deposited: st.deposited, closing: !!st.closing, closed: !!st.closed }
  }

  /** How many per-channel locks are held or queued (for tests: refused requests must leave none). */
  get lockCount(): number {
    return this.locks.size
  }

  /** How much the relay is keeping track of (for tests and operators). */
  get counts() {
    return { channels: this.channels.size, jobs: this.jobs.size, payouts: this.payouts.open }
  }

  info() {
    return {
      relay: this.key.publicKey(),
      token: this.token,
      channelWasm: this.channelWasmHash,
      hostsOnline: this.hosts.online,
      maxJobSeconds: this.maxJobSeconds,
    }
  }
}

/** The host answered that it has no such job: it restarted, for example. */
const hostForgot = (e: unknown) => e instanceof HostCallError && e.hostStatus === 404

/** Five jobs that come to nothing in a row, then one every 30 seconds. */
const newFailures = () => new TokenBucket(1 / 30, 5)

const savedWinner = ({ host, hostUrl, price }: Winner) => ({
  host: { id: host.id, owner: host.owner, hostKey: host.hostKey, hardware: host.hardware },
  hostUrl,
  price: price.toString(),
})
