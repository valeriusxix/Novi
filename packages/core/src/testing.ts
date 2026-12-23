import { sha256 } from '@noble/hashes/sha2.js'
import { Keypair, scValToNative, StrKey } from '@stellar/stellar-sdk'
import { LocalBeacon, roundAt } from './beacon.ts'
import { jobTag, JOB_STATES, PAPERS, readHost, readJob, type Claim, type Job, type JobState, type MarketConfig, type MarketContract, type MarketHost, type Paper } from './market.ts'
import { XLM_SAC_TESTNET } from './network.ts'
import { CLIENT, sealKeyFrom, type Evidence, type SealKey } from './seal.ts'
import type { Call, Caller, SentTx } from './soroban.ts'

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b))

/**
 * A market in memory, for tests of the programs around the contract. It keeps
 * what is posted, bid, delivered and rejected, without any of the contract's
 * rules, and notes every call. (The contract itself is tested in
 * contracts/market, and with everything around it by `npm run local`.)
 */
export class FakeMarket {
  readonly id = StrKey.encodeContract(Buffer.alloc(32, 7))
  readonly operator = Keypair.random()
  readonly judge = Keypair.random()
  /** What others seal for the two of them. */
  operatorSeal = sealKeyFrom(Keypair.random().rawSecretKey(), 'operator')
  judgeSeal = sealKeyFrom(Keypair.random().rawSecretKey(), 'judge')
  postFee = 1n
  hostBond = 50n
  readonly beacon: LocalBeacon
  /** Calls that were made, by whom, with plain values. */
  readonly sent: { fn: string; by: string; args: unknown[] }[] = []
  /** Makes the next call fail. */
  failNext?: Error
  /** Makes the next call fail for whoever sent it, although it took effect. */
  loseNext?: Error
  private raw: Record<string, unknown>[] = []
  private rawHosts: Record<string, unknown>[] = []
  private boxes = new Map<string, Uint8Array>()
  private papers = new Map<string, Uint8Array>()
  private reasons = new Map<string, Evidence & { sealKey: Uint8Array }>()
  private claims = new Map<string, Claim>()

  constructor() {
    this.beacon = new LocalBeacon(Math.floor(Date.now() / 1000) - 1000, 1)
  }

  /** What the programs under test take. */
  get contract(): MarketContract {
    return this as unknown as MarketContract
  }

  async config(): Promise<MarketConfig> {
    return {
      admin: this.operator.publicKey(),
      operator: this.operator.publicKey(),
      judge: this.judge.publicKey(),
      token: XLM_SAC_TESTNET,
      sealKey: this.operatorSeal.publicKey,
      judgeKey: this.judgeSeal.publicKey,
      feeBps: 100,
      ratingUnit: 10_000_000n,
      minLock: 10n,
      postFee: this.postFee,
      hostBond: this.hostBond,
      beaconGenesis: this.beacon.genesis,
      beaconPeriod: this.beacon.period,
    }
  }

  tag = (job: number) => jobTag(this.id, job)

  async job(id: number): Promise<Job> {
    return readJob(this.raw[id])
  }
  async jobCount(): Promise<number> {
    return this.raw.length
  }
  async recent(n: number, before = 0): Promise<Job[]> {
    const end = before || this.raw.length
    return this.raw.slice(Math.max(0, end - n), end).reverse().map(readJob)
  }
  async sealed(job: number, who: number): Promise<Uint8Array | undefined> {
    return this.boxes.get(`${job}/${who}`)
  }
  async paper(job: number, which: Paper): Promise<Uint8Array | undefined> {
    return this.papers.get(`${job}/${which}`)
  }
  async evidence(job: number, who: number): Promise<(Evidence & { sealKey: Uint8Array }) | undefined> {
    return this.reasons.get(`${job}/${who}`)
  }
  async claim(job: number, hostId: number): Promise<Claim | undefined> {
    return this.claims.get(`${job}/${hostId}`)
  }
  async posted(client: string, details: Uint8Array): Promise<number | undefined> {
    const at = this.raw.findIndex((j) => j.client === client && same((j.terms as { details: Uint8Array }).details, details))
    return at < 0 ? undefined : at
  }
  async dismissed(): Promise<boolean> {
    return false
  }
  async host(id: number): Promise<MarketHost> {
    return readHost(this.rawHosts[id])
  }
  async hostOf(account: string): Promise<MarketHost | undefined> {
    const h = this.rawHosts.find((x) => x.account === account)
    return h && readHost(h)
  }

  /** Change a job by hand, in the contract's own words. */
  set(id: number, state: JobState, part: Record<string, unknown> = {}): void {
    Object.assign(this.raw[id], { state: JOB_STATES.indexOf(state), ...part })
  }
  setPaper(id: number, which: Paper, letter: Uint8Array | undefined): void {
    if (letter) this.papers.set(`${id}/${which}`, letter)
    else this.papers.delete(`${id}/${which}`)
    if (which === 'result' && letter) this.raw[id].result = sha256(letter)
  }
  setBox(id: number, who: number, box: Uint8Array): void {
    this.boxes.set(`${id}/${who}`, box)
  }

  /** The operator says why it leaves this host's bid out. */
  leaveOut(id: number, slot: number, evidence: Evidence, by: SealKey = this.operatorSeal): void {
    const j = this.raw[id] as { hosts: number[]; unreadable: number }
    j.unreadable |= 1 << slot
    this.reasons.set(`${id}/${j.hosts[slot]}`, { ...evidence, sealKey: by.publicKey })
  }

  async send(from: Pick<Caller, 'address'>, { fn, args: vals }: Call): Promise<SentTx> {
    const args = vals.map((v) => scValToNative(v) as unknown)
    if (this.failNext) {
      const e = this.failNext
      this.failNext = undefined
      throw e
    }
    this.sent.push({ fn, by: from.address, args })
    const sent = { hash: `tx${this.sent.length}`, returnValue: this.keep(fn, args) }
    if (this.loseNext) {
      const e = this.loseNext
      this.loseNext = undefined
      throw e
    }
    return sent
  }

  private keep(fn: string, args: unknown[]): unknown {
    const now = Math.floor(Date.now() / 1000)
    if (fn === 'register') {
      const [account, box_key, name, hardware] = args
      const none = { balance: 0n, locked: 0n, earned: 0n, strikes: 0, suspended_until: 0n, won: 0, done: 0, missed: 0, handed_back: 0 }
      return this.rawHosts.push({ id: this.rawHosts.length, account, box_key, name, hardware, verified: false, rating: 300, bond: this.hostBond, ...none }) - 1
    }
    if (fn === 'post' || fn === 'post_paid') {
      const [client, terms, box, letter] = args as [string, Record<string, unknown>, Uint8Array, Uint8Array]
      const id = this.raw.length
      const lock = BigInt(String(terms.lock))
      if (this.raw.some((j) => j.client === client && same((j.terms as { details: Uint8Array }).details, terms.details as Uint8Array))) throw new Error('HostError: Error(Contract, #128)')
      const empty = { judge: this.judge.publicKey(), judge_key: this.judgeSeal.publicKey, claims: 0, budget: 0n, bids: 0, hosts: [], ratings: [], commitments: [], standby: 0, unreadable: 0, tried: 0, winner: CLIENT, price: 0n, time: 0, started_at: 0n, due_at: 0n }
      this.raw.push({ id, state: 0, client, terms, opened_at: now, round: roundAt(this.beacon, Number(terms.closes_at) + 6), deposit: lock / 10n, escrow: lock - this.postFee, ...empty })
      this.setBox(id, CLIENT, box)
      this.setPaper(id, 'job', letter)
      return id
    }
    if (fn === 'bid' || fn === 'bid_paid') {
      const [job, hostId, commitment, box, standby] = args as [number, number, Uint8Array, Uint8Array, boolean]
      const j = this.raw[job] as { bids: number; hosts: number[]; ratings: number[]; commitments: Uint8Array[]; standby: number }
      j.hosts.push(hostId)
      j.ratings.push(Number(this.rawHosts[hostId].rating))
      j.commitments.push(commitment)
      if (standby) j.standby |= 1 << j.bids
      j.bids++
      this.setBox(job, hostId, box)
    }
    if (fn === 'award') {
      const [job, winner, price, time, budget, , , handover] = args as [number, number, bigint, number, bigint, unknown, unknown, Uint8Array]
      const over = winner === CLIENT
      this.set(job, over ? 'no-winner' : 'working', { winner, price, time, budget, started_at: BigInt(now), due_at: BigInt(now + Number(time)) })
      this.setPaper(job, 'handover', handover)
    }
    if (fn === 'hand_back') {
      const [job, sealed] = args as [number, Uint8Array | null]
      const j = this.raw[job] as { hosts: number[]; winner: number; tried: number; claims: number; deposit: bigint }
      const bit = 1 << j.winner
      if (sealed) this.claims.set(`${job}/${j.hosts[j.winner]}`, { at: now, lost: j.deposit / 2n, handover: this.papers.get(`${job}/handover`), sealed })
      this.set(job, 'missed', { tried: j.tried | bit, claims: sealed ? j.claims | bit : j.claims, winner: CLIENT })
    }
    if (fn === 'answer_claim') {
      const [job, hostId] = args as [number, number]
      const j = this.raw[job] as { hosts: number[]; claims: number }
      j.claims &= ~(1 << j.hosts.indexOf(hostId))
    }
    const paper = { deliver: 'result', reject: 'complaint' }[fn] as Paper | undefined
    if (paper && PAPERS.includes(paper)) {
      this.setPaper(args[0] as number, paper, args[1] as Uint8Array)
      this.set(args[0] as number, fn === 'deliver' ? 'delivered' : 'disputed')
    }
    const end = { cancel: 'cancelled', expire: 'missed', settle: 'paid', approve: 'paid', close: 'undecided', judge: args[1] ? 'paid' : 'refunded' }[fn] as JobState | undefined
    if (end) this.set(args[0] as number, end)
    return undefined
  }

  /** The names of the calls so far. */
  get calls(): string[] {
    return this.sent.map((s) => s.fn)
  }
}
