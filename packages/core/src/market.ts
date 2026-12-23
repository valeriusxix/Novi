import { sha256 } from '@noble/hashes/sha2.js'
import { Address, hash, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk'
import { TESTNET, XLM_SAC_TESTNET } from './network.ts'
import type { Weights } from './score.ts'
import { CLIENT, utf8, concat, type Evidence, type SealedOffer } from './seal.ts'
import { simulateCall, type Call, type Caller, type SentTx } from './soroban.ts'

/** The market contract (contracts/market), read and called from TypeScript. */

export interface MarketConfig {
  admin: string
  operator: string
  judge: string
  token: string
  /** The operator's key that jobs, budgets and bids are sealed for. */
  sealKey: Uint8Array
  judgeKey: Uint8Array
  /** Hundredths of a percent. */
  feeBps: number
  /** A job of this price counts in full towards a rating. */
  ratingUnit: bigint
  /** The least a job locks. */
  minLock: bigint
  /** What posting a job costs. It is part of the lock, goes to the operator, and does not come back. */
  postFee: bigint
  /** What a host puts up to join, and has back after its first good jobs. */
  hostBond: bigint
  beaconGenesis: number
  beaconPeriod: number
}

export interface MarketHost {
  id: number
  account: string
  /** Jobs it wins are sealed for this key. */
  boxKey: Uint8Array
  name: string
  hardware: string
  verified: boolean
  /** Money it has in the market: free, and locked as deposits. */
  balance: bigint
  locked: bigint
  /** What it put up to join, if it does not have that back yet. */
  bond: bigint
  /** Out of 1000. */
  rating: number
  strikes: number
  suspendedUntil: number
  won: number
  done: number
  missed: number
  handedBack: number
  earned: bigint
}

export interface Terms {
  kind: string
  /** What everybody may know about the job. */
  summary: string
  /** `detailsHash` of the full job. */
  details: Uint8Array
  /** Results are sealed for this key. */
  replyKey: Uint8Array
  /** What the client puts in escrow, for all to see. */
  lock: bigint
  /** The commitment to its budget. */
  budget: Uint8Array
  weights: Weights
  /** Bids are taken before this time (unix seconds). */
  closesAt: number
  /** Seconds: for the work at most, and for the client to look at the result. */
  maxTime: number
  reviewTime: number
  /** Whether the next best bid takes over if the winner lets the job down. */
  fallback: boolean
  /** Hosts rated below this cannot bid. */
  minRating: number
}

/** In the contract's order. From `paid` on, the job is over. */
export const JOB_STATES = ['open', 'working', 'delivered', 'disputed', 'rematch', 'paid', 'no-winner', 'missed', 'cancelled', 'refunded', 'undecided'] as const
export type JobState = (typeof JOB_STATES)[number]
export const isOver = (state: JobState) => JOB_STATES.indexOf(state) >= JOB_STATES.indexOf('paid')

export interface JobBid {
  hostId: number
  /** The host's rating when it bid. */
  rating: number
  commitment: Uint8Array
  /** It can take over if the winner lets the job down. */
  standby: boolean
  /** The operator could not open it. */
  unreadable: boolean
  /** It won, and let the job down. */
  tried: boolean
  /** It handed the job back, says that this was not its fault, and has no answer from the judge. */
  claims: boolean
}

export interface Job {
  id: number
  state: JobState
  client: string
  terms: Terms
  openedAt: number
  /** The beacon round that opens the bids. */
  round: bigint
  /** What each bidder puts up, and a client that rejects a result. */
  deposit: bigint
  /** The client's money that is in the contract now. */
  escrow: bigint
  /** Known once bidding is over. */
  budget?: bigint
  bids: JobBid[]
  /** The winner's place among the bids, and its offer. */
  winner?: { slot: number; hostId: number; price: bigint; time: number }
  startedAt?: number
  /** When the next step has to be taken, by the host, the client, the judge or the operator. */
  dueAt?: number
  /** SHA-256 of the sealed result. */
  result?: Uint8Array
  /** Who decides about this job, and the key to seal for it. It stays the one there was when the job was posted. */
  judge: string
  judgeKey: Uint8Array
}

/** What a host says about a job that it handed back (see claim.ts). */
export interface Claim {
  /** Unix seconds */
  at: number
  /** The part of its deposit that is at stake. */
  lost: bigint
  /** What the operator had handed it. */
  handover?: Uint8Array
  sealed: Uint8Array
}

/** What parties hand each other through the contract, in its order. */
export const PAPERS = ['job', 'handover', 'result', 'complaint'] as const
export type Paper = (typeof PAPERS)[number]

/** Seconds the judge has to decide a dispute or to answer a claim, as in the contract. */
export const JUDGE_WITHIN = 7 * 86_400

const NOBODY = CLIENT

const bytes = (v: unknown) => new Uint8Array(v as Uint8Array)
const big = (v: unknown) => BigInt(String(v))
type Raw = Record<string, unknown>

function readConfig(v: Raw): MarketConfig {
  return {
    admin: String(v.admin),
    operator: String(v.operator),
    judge: String(v.judge),
    token: String(v.token),
    sealKey: bytes(v.seal_key),
    judgeKey: bytes(v.judge_key),
    feeBps: Number(v.fee_bps),
    ratingUnit: big(v.rating_unit),
    minLock: big(v.min_lock),
    postFee: big(v.post_fee),
    hostBond: big(v.host_bond),
    beaconGenesis: Number(v.beacon_genesis),
    beaconPeriod: Number(v.beacon_period),
  }
}

export function readHost(v: Raw): MarketHost {
  return {
    id: Number(v.id),
    account: String(v.account),
    boxKey: bytes(v.box_key),
    name: String(v.name),
    hardware: String(v.hardware),
    verified: Boolean(v.verified),
    balance: big(v.balance),
    locked: big(v.locked),
    bond: big(v.bond),
    rating: Number(v.rating),
    strikes: Number(v.strikes),
    suspendedUntil: Number(v.suspended_until),
    won: Number(v.won),
    done: Number(v.done),
    missed: Number(v.missed),
    handedBack: Number(v.handed_back),
    earned: big(v.earned),
  }
}

export function readJob(v: Raw): Job {
  const t = v.terms as Raw
  const w = t.weights as Raw
  const hosts = v.hosts as number[]
  const ratings = v.ratings as number[]
  const commitments = v.commitments as Uint8Array[]
  const has = (mask: unknown, i: number) => ((Number(mask) >> i) & 1) === 1
  const state = JOB_STATES[Number(v.state)]
  const slot = Number(v.winner)
  const some = (n: unknown) => Number(n) || undefined
  return {
    id: Number(v.id),
    state,
    client: String(v.client),
    terms: {
      kind: String(t.kind),
      summary: String(t.summary),
      details: bytes(t.details),
      replyKey: bytes(t.reply_key),
      lock: big(t.lock),
      budget: bytes(t.budget),
      weights: { price: Number(w.price), rating: Number(w.rating), time: Number(w.time) },
      closesAt: Number(t.closes_at),
      maxTime: Number(t.max_time),
      reviewTime: Number(t.review_time),
      fallback: Boolean(t.fallback),
      minRating: Number(t.min_rating),
    },
    openedAt: Number(v.opened_at),
    round: big(v.round),
    deposit: big(v.deposit),
    escrow: big(v.escrow),
    budget: state === 'open' || state === 'cancelled' ? undefined : big(v.budget),
    bids: Array.from({ length: Number(v.bids) }, (_, i) => ({
      hostId: Number(hosts[i]),
      rating: Number(ratings[i]),
      commitment: bytes(commitments[i]),
      standby: has(v.standby, i),
      unreadable: has(v.unreadable, i),
      tried: has(v.tried, i),
      claims: has(v.claims, i),
    })),
    winner: slot === NOBODY ? undefined : { slot, hostId: Number(hosts[slot]), price: big(v.price), time: Number(v.time) },
    startedAt: some(v.started_at),
    dueAt: some(v.due_at),
    result: v.result ? bytes(v.result) : undefined,
    judge: String(v.judge),
    judgeKey: bytes(v.judge_key),
  }
}

const u32 = (n: number) => nativeToScVal(n, { type: 'u32' })
const u64 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: 'u64' })
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' })
const text = (s: string) => nativeToScVal(s, { type: 'string' })
const symbol = (s: string) => nativeToScVal(s, { type: 'symbol' })
const blob = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b))
const address = (a: string) => new Address(a).toScVal()

/** A contract struct: a map with its keys in order. */
function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  const entries = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1))
  return xdr.ScVal.scvMap(entries.map(([key, val]) => new xdr.ScMapEntry({ key: symbol(key), val })))
}

/** The number that ties a bid to one job, in one contract, on one network (`tag` in the contract). */
export function jobTag(market: string, job: number, passphrase: string = TESTNET.passphrase): Uint8Array {
  const map = struct({ domain: symbol('job'), job: u32(job), market: address(market), network: blob(hash(Buffer.from(passphrase))) })
  const tag = new Uint8Array(hash(Buffer.from(map.toXdr())))
  tag[0] = 0
  return tag
}

/** What a budget is sealed for: a job has no number yet when it is posted, so its client and contents stand for it. */
export function budgetTag(market: string, client: string, details: Uint8Array): Uint8Array {
  return sha256(concat(utf8(`budget in ${market} of ${client}: `), details))
}

/** `MarketConfig` as the contract's constructor takes it. */
export function configScVal(c: MarketConfig): xdr.ScVal {
  return struct({
    admin: address(c.admin),
    operator: address(c.operator),
    judge: address(c.judge),
    token: address(c.token),
    seal_key: blob(c.sealKey),
    judge_key: blob(c.judgeKey),
    fee_bps: u32(c.feeBps),
    rating_unit: i128(c.ratingUnit),
    min_lock: i128(c.minLock),
    post_fee: i128(c.postFee),
    host_bond: i128(c.hostBond),
    beacon_genesis: u64(c.beaconGenesis),
    beacon_period: u64(c.beaconPeriod),
  })
}

function termsScVal(t: Terms): xdr.ScVal {
  return struct({
    kind: symbol(t.kind),
    summary: text(t.summary),
    details: blob(t.details),
    reply_key: blob(t.replyKey),
    lock: i128(t.lock),
    budget: blob(t.budget),
    weights: struct({ price: u32(t.weights.price), rating: u32(t.weights.rating), time: u32(t.weights.time) }),
    closes_at: u64(t.closesAt),
    max_time: u32(t.maxTime),
    review_time: u32(t.reviewTime),
    fallback: nativeToScVal(t.fallback),
    min_rating: u32(t.minRating),
  })
}

export interface AwardArgs {
  /** The winner's place among the bids, or undefined if there is none. */
  winner?: number
  price: bigint
  time: number
  budget: bigint
  unreadable: { slot: number; shared: Uint8Array; proof: Uint8Array }[]
  proof: Uint8Array
  /** The full job, sealed for the winner. */
  handover: Uint8Array
}

/** What the contract's errors (contracts/market/src/types.rs) mean to whoever made the call. */
const REFUSALS: Record<number, string> = {
  101: 'the amount is not possible',
  102: 'there is no such money in the market',
  110: 'there is no such host',
  111: 'this account has joined as a host already',
  112: 'the name or the hardware is longer than 64 characters',
  113: 'this host has let down too many jobs and is suspended',
  114: 'the client of this job takes no bids from hosts with a rating as low as this one has',
  120: 'there is no such job',
  121: 'the terms do not add up: check the times, the weights and the length of the summary',
  122: 'bidding for this job is over',
  123: 'bidding for this job is still on, or it has bids already',
  124: 'this job has as many bids as it can take',
  125: 'this host has bid for this job already',
  126: 'the sealed bid is not one the market can take',
  127: 'nobody can bid for a job of their own',
  128: 'this very job has been posted already',
  130: 'the job is past that step, or not there yet',
  132: 'the budget is more than was locked for the job, less the price of posting it',
  133: 'the proof does not hold',
  134: 'it is too early for that',
  135: 'it is too late for that',
  136: 'a result is worth one to five stars',
  137: 'it is too long: the market passes on up to 8 KB, and a job may take up 5 KB of that',
  138: 'this host has not asked for its deposit back, or has its answer',
  139: 'the judge of this job has been dismissed, and nobody decides in its place',
  140: 'nobody has been named as the next admin',
}

/** The market's own reason for refusing a call, in words. Undefined if something else went wrong. */
export function refusal(e: unknown): string | undefined {
  // The first error is the innermost one, so the one it all began with.
  const code = /Error\(Contract, #(\d+)\)/.exec(e instanceof Error ? e.message : String(e))?.[1]
  return REFUSALS[Number(code)]
}

/** The market's calls. `MarketContract` sends them; an x402 request carries one inside. */
export const calls = {
  /** `bond` is what the market asks of a new host (`MarketConfig.hostBond`). */
  register: (account: string, boxKey: Uint8Array, name: string, hardware: string, bond: bigint): Call => ({ fn: 'register', args: [address(account), blob(boxKey), text(name), text(hardware)], pays: bond }),
  topUp: (from: string, hostId: number, amount: bigint): Call => ({ fn: 'top_up', args: [address(from), u32(hostId), i128(amount)], pays: amount }),
  withdraw: (hostId: number, amount: bigint): Call => ({ fn: 'withdraw', args: [u32(hostId), i128(amount)] }),
  setVerified: (hostId: number, verified: boolean): Call => ({ fn: 'set_verified', args: [u32(hostId), nativeToScVal(verified)] }),
  setPeople: (p: Pick<MarketConfig, 'operator' | 'sealKey' | 'judge' | 'judgeKey'>): Call => ({ fn: 'set_people', args: [address(p.operator), blob(p.sealKey), address(p.judge), blob(p.judgeKey)] }),
  /** Name the next admin, who then has to accept. */
  setAdmin: (admin: string): Call => ({ fn: 'set_admin', args: [address(admin)] }),
  acceptAdmin: (): Call => ({ fn: 'accept_admin', args: [] }),
  dismissJudge: (judge: string): Call => ({ fn: 'dismiss_judge', args: [address(judge)] }),

  post: (client: string, t: Terms, budgetBox: Uint8Array, sealedJob: Uint8Array): Call => ({ fn: 'post', args: [address(client), termsScVal(t), blob(budgetBox), blob(sealedJob)], pays: t.lock }),
  /** With an x402 payment of the lock next to it. */
  postPaid: (client: string, t: Terms, budgetBox: Uint8Array, sealedJob: Uint8Array): Call => ({ fn: 'post_paid', args: [address(client), termsScVal(t), blob(budgetBox), blob(sealedJob)] }),
  bid: (job: Pick<Job, 'id' | 'deposit'>, hostId: number, bid: SealedOffer, standby: boolean): Call => ({
    fn: 'bid',
    args: [u32(job.id), u32(hostId), blob(bid.commitment), blob(bid.box), nativeToScVal(standby)],
    pays: job.deposit,
  }),
  /** With an x402 payment of `paid` next to it. */
  bidPaid: (job: number, hostId: number, bid: SealedOffer, standby: boolean, paid: bigint): Call => ({
    fn: 'bid_paid',
    args: [u32(job), u32(hostId), blob(bid.commitment), blob(bid.box), nativeToScVal(standby), i128(paid)],
  }),
  award: (job: number, a: AwardArgs): Call => {
    const unreadable = a.unreadable.map((u) => struct({ slot: u32(u.slot), shared: blob(u.shared), proof: blob(u.proof) }))
    return { fn: 'award', args: [u32(job), u32(a.winner ?? NOBODY), u64(a.price), u32(a.time), u64(a.budget), xdr.ScVal.scvVec(unreadable), blob(a.proof), blob(a.handover)] }
  },
  cancel: (job: number): Call => ({ fn: 'cancel', args: [u32(job)] }),
  deliver: (job: number, sealedResult: Uint8Array): Call => ({ fn: 'deliver', args: [u32(job), blob(sealedResult)] }),
  /** `claim`: why that is not the host's fault, for the judge (`sealClaim`). */
  handBack: (job: number, claim?: Uint8Array): Call => ({ fn: 'hand_back', args: [u32(job), claim ? blob(claim) : xdr.ScVal.scvVoid()] }),
  answerClaim: (job: number, hostId: number, agree: boolean): Call => ({ fn: 'answer_claim', args: [u32(job), u32(hostId), nativeToScVal(agree)] }),
  expire: (job: number): Call => ({ fn: 'expire', args: [u32(job)] }),
  approve: (job: number, stars: number): Call => ({ fn: 'approve', args: [u32(job), u32(stars)] }),
  settle: (job: number): Call => ({ fn: 'settle', args: [u32(job)] }),
  reject: (job: Pick<Job, 'id' | 'deposit'>, sealedComplaint: Uint8Array): Call => ({ fn: 'reject', args: [u32(job.id), blob(sealedComplaint)], pays: job.deposit }),
  judge: (job: number, payHost: boolean): Call => ({ fn: 'judge', args: [u32(job), nativeToScVal(payHost)] }),
  close: (job: number): Call => ({ fn: 'close', args: [u32(job)] }),
  collect: (who: string): Call => ({ fn: 'collect', args: [address(who)] }),
}

/** How long the market's set-up is good for before it is read again. Its people and their keys can be replaced. */
const CONFIG_FOR_MS = 60_000

export class MarketContract {
  private known?: { config: Promise<MarketConfig>; until: number }

  constructor(
    readonly server: rpc.Server,
    readonly id: string,
  ) {}

  private view(fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
    // The source is only a name for a read: any account will do.
    return simulateCall(this.server, 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', this.id, fn, args)
  }

  /** How the market is set up. Read again after a minute, or right now if it has to be `fresh`. */
  async config(fresh = false): Promise<MarketConfig> {
    if (fresh || !this.known || Date.now() > this.known.until) {
      const config = this.view('config').then((c) => {
        const read = readConfig(c as Raw)
        // All amounts here are in XLM. With another token the same number would be other money.
        if (read.token !== XLM_SAC_TESTNET) throw new Error('this market is not paid in XLM')
        return read
      })
      const known = (this.known = { config, until: Date.now() + CONFIG_FOR_MS })
      config.catch(() => this.known === known && (this.known = undefined))
    }
    return this.known.config
  }

  async job(id: number): Promise<Job> {
    return readJob((await this.view('job', u32(id))) as Raw)
  }

  jobCount(): Promise<number> {
    return this.view('job_count').then(Number)
  }

  /** The latest `n` jobs (at most 20), newest first, or those before job `before`. */
  async recent(n: number, before = 0): Promise<Job[]> {
    return ((await this.view('recent', u32(before), u32(n))) as Raw[]).map(readJob)
  }

  /** A sealed bid, or the client's sealed budget (`CLIENT`). */
  async sealed(job: number, who: number): Promise<Uint8Array | undefined> {
    const box = await this.view('sealed', u32(job), u32(who))
    return box ? bytes(box) : undefined
  }

  /** Why the operator left a host's bid out, if it did, and the operator's key at that time. */
  async evidence(job: number, hostId: number): Promise<(Evidence & { sealKey: Uint8Array }) | undefined> {
    const e = (await this.view('evidence', u32(job), u32(hostId))) as Raw | null | undefined
    return e ? { sealKey: bytes(e.seal_key), shared: bytes(e.shared), proof: bytes(e.proof) } : undefined
  }

  /** What a host says about a job that it handed back, while it is kept. */
  async claim(job: number, hostId: number): Promise<Claim | undefined> {
    const c = (await this.view('claim', u32(job), u32(hostId))) as Raw | null | undefined
    return c ? { at: Number(c.at), lost: big(c.lost), handover: c.handover ? bytes(c.handover) : undefined, sealed: bytes(c.sealed) } : undefined
  }

  /** The job that a client posted with these details, if it was not long ago. */
  async posted(client: string, details: Uint8Array): Promise<number | undefined> {
    const id = await this.view('posted', address(client), blob(details))
    return id === undefined || id === null ? undefined : Number(id)
  }

  /** Whether the admin has dismissed this judge. Then it decides nothing any more, and nobody else does in its place. */
  dismissed(judge: string): Promise<boolean> {
    return this.view('dismissed', address(judge)).then(Boolean)
  }

  /** Who has been named as the next admin and has not accepted yet. */
  async nextAdmin(): Promise<string | undefined> {
    const admin = await this.view('next_admin')
    return admin ? String(admin) : undefined
  }

  async paper(job: number, which: Paper): Promise<Uint8Array | undefined> {
    const letter = await this.view('paper', u32(job), u32(PAPERS.indexOf(which)))
    return letter ? bytes(letter) : undefined
  }

  async host(id: number): Promise<MarketHost> {
    return readHost((await this.view('host', u32(id))) as Raw)
  }

  async hostOf(account: string): Promise<MarketHost | undefined> {
    const h = await this.view('host_of', address(account))
    return h ? readHost(h as Raw) : undefined
  }

  /** Every host. */
  async hosts(): Promise<MarketHost[]> {
    const all: MarketHost[] = []
    for (;;) {
      const page = ((await this.view('hosts', u32(all.length), u32(50))) as Raw[]).map(readHost)
      all.push(...page)
      if (page.length < 50) return all
    }
  }

  /** What the market holds for others or keeps, and how much of that nobody will ever get. */
  async held(): Promise<{ held: bigint; sunk: bigint }> {
    const [held, sunk] = ((await this.view('held')) as unknown[]).map(big)
    return { held, sunk }
  }

  tag = (job: number) => jobTag(this.id, job)

  /** Send one of `calls`. */
  send(from: Caller, call: Call): Promise<SentTx> {
    return from.call(this.server, this.id, call)
  }
}
