import { Address, hash, Keypair, nativeToScVal, rpc, StrKey, xdr } from '@stellar/stellar-sdk'
import { signHostProof } from './hostProof.ts'
import { TESTNET } from './network.ts'
import { jobHash, type JobSpec } from './protocol.ts'
import { sha256 } from './receipts.ts'
import type { SealedBid } from './seal.ts'
import { invoke, simulateCall, type SentTx } from './soroban.ts'

/** The market contract (contracts/market), read and called from TypeScript. */

export interface MarketConfig {
  admin: string
  relay: string
  token: string
  /** The relay's key that hosts seal prices for. */
  sealKey: Uint8Array
  stake: bigint
  beaconGenesis: number
  beaconPeriod: number
}

export interface MarketHost {
  id: number
  owner: string
  /** The host's own key as G... It signs results, and its account sends bids. */
  hostKey: string
  hardware: string
  active: boolean
  verified: boolean
  bond: bigint
  won: number
  missed: number
  jobs: number
  seconds: number
  earned: bigint
}

/** In the contract's order. */
export const AUCTION_STATES = ['open', 'awarded', 'accepted', 'paid', 'unpaid', 'no-winner', 'forfeited'] as const
export type AuctionState = (typeof AUCTION_STATES)[number]

export interface AuctionBid {
  hostId: number
  commitment: Uint8Array
  /** The relay said it could not be opened. */
  unreadable: boolean
}

export interface Auction {
  id: number
  state: AuctionState
  kind: string
  /** Salted hash of the job (`jobCommitment`), hex. */
  job: string
  maxPrice: bigint
  maxSeconds: number
  openedAt: number
  closesAt: number
  /** The beacon round that opens the prices. */
  round: bigint
  bids: AuctionBid[]
  /** The winner's host id. */
  winner?: number
  /** What it is paid per second. */
  price?: bigint
  acceptBy?: number
  seconds: number
}

const NOBODY = 0xffff_ffff

const bytes = (v: unknown) => new Uint8Array(v as Uint8Array)
const big = (v: unknown) => BigInt(String(v))

function readConfig(v: Record<string, unknown>): MarketConfig {
  return {
    admin: String(v.admin),
    relay: String(v.relay),
    token: String(v.token),
    sealKey: bytes(v.seal_key),
    stake: big(v.stake),
    beaconGenesis: Number(v.beacon_genesis),
    beaconPeriod: Number(v.beacon_period),
  }
}

export function readHost(v: Record<string, unknown>): MarketHost {
  return {
    id: Number(v.id),
    owner: String(v.owner),
    hostKey: StrKey.encodeEd25519PublicKey(Buffer.from(bytes(v.host_key))),
    hardware: String(v.hardware),
    active: Boolean(v.active),
    verified: Boolean(v.verified),
    bond: big(v.bond),
    won: Number(v.won),
    missed: Number(v.missed),
    jobs: Number(v.jobs),
    seconds: Number(v.seconds),
    earned: big(v.earned),
  }
}

export function readAuction(v: Record<string, unknown>): Auction {
  const hosts = v.hosts as number[]
  const commitments = v.commitments as Uint8Array[]
  const winner = Number(v.winner)
  return {
    id: Number(v.id),
    state: AUCTION_STATES[Number(v.state)],
    kind: String(v.kind),
    job: Buffer.from(bytes(v.job)).toString('hex'),
    maxPrice: big(v.max_price),
    maxSeconds: Number(v.max_seconds),
    openedAt: Number(v.opened_at),
    closesAt: Number(v.closes_at),
    round: big(v.round),
    bids: Array.from({ length: Number(v.bids) }, (_, i) => ({
      hostId: Number(hosts[i]),
      commitment: bytes(commitments[i]),
      unreadable: ((Number(v.unreadable) >> i) & 1) === 1,
    })),
    winner: winner === NOBODY ? undefined : winner,
    price: winner === NOBODY ? undefined : big(v.price),
    acceptBy: winner === NOBODY ? undefined : Number(v.accept_by),
    seconds: Number(v.seconds),
  }
}

/** The number that ties a commitment to one auction, in one contract, on one network (`tag` in the contract). */
export function auctionTag(market: string, auction: number, passphrase = TESTNET.passphrase): Uint8Array {
  const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: nativeToScVal(key, { type: 'symbol' }), val })
  const map = xdr.ScVal.scvMap([
    entry('auction', nativeToScVal(auction, { type: 'u32' })),
    entry('domain', nativeToScVal('auction', { type: 'symbol' })),
    entry('market', new Address(market).toScVal()),
    entry('network', xdr.ScVal.scvBytes(hash(Buffer.from(passphrase)))),
  ])
  const tag = new Uint8Array(hash(Buffer.from(map.toXDR())))
  tag[0] = 0
  return tag
}

/**
 * What goes on chain about a job: a hash that says nothing without the salt.
 * (Without one, a short job could be found by trying.) The renter, the winner
 * and whoever holds the receipt can check that it is the job that was run.
 */
export function jobCommitment(spec: JobSpec | string, saltHex: string): string {
  const inner = typeof spec === 'string' ? spec : jobHash(spec)
  return sha256(`market/job/1\n${saltHex}\n${inner}`).toString('hex')
}

const u32 = (n: number) => nativeToScVal(n, { type: 'u32' })
const u64 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: 'u64' })
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' })
const blob = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b))
const address = (a: string) => new Address(a).toScVal()

/** `MarketConfig` as the contract's constructor takes it. */
export function configScVal(c: MarketConfig): xdr.ScVal {
  const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: nativeToScVal(key, { type: 'symbol' }), val })
  return xdr.ScVal.scvMap([
    entry('admin', address(c.admin)),
    entry('beacon_genesis', u64(c.beaconGenesis)),
    entry('beacon_period', u64(c.beaconPeriod)),
    entry('relay', address(c.relay)),
    entry('seal_key', blob(c.sealKey)),
    entry('stake', i128(c.stake)),
    entry('token', address(c.token)),
  ])
}

export interface AwardArgs {
  /** The winner's place among the bids, or undefined if there is none. */
  winner?: number
  price: bigint
  unreadable: { slot: number; shared: Uint8Array; proof: Uint8Array }[]
  proof?: Uint8Array
}

export class MarketContract {
  constructor(
    readonly server: rpc.Server,
    readonly id: string,
  ) {}

  private view(fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
    // The source is only a name for a read: any account will do.
    return simulateCall(this.server, 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', this.id, fn, args)
  }

  async config(): Promise<MarketConfig> {
    return readConfig((await this.view('config')) as Record<string, unknown>)
  }

  async auction(id: number): Promise<Auction> {
    return readAuction((await this.view('auction', u32(id))) as Record<string, unknown>)
  }

  auctionCount(): Promise<number> {
    return this.view('auction_count').then(Number)
  }

  /** The latest `n` auctions (at most 20), newest first. */
  async recent(n: number): Promise<Auction[]> {
    return ((await this.view('recent', u32(n))) as Record<string, unknown>[]).map(readAuction)
  }

  async sealed(auction: number, hostId: number): Promise<Uint8Array | undefined> {
    const box = await this.view('sealed', u32(auction), u32(hostId))
    return box ? bytes(box) : undefined
  }

  async hosts(): Promise<MarketHost[]> {
    return ((await this.view('list_active')) as Record<string, unknown>[]).map(readHost)
  }

  async host(id: number): Promise<MarketHost> {
    return readHost((await this.view('get_host', u32(id))) as Record<string, unknown>)
  }

  async hostByKey(hostKey: string): Promise<MarketHost | undefined> {
    const h = await this.view('host_by_key', blob(Keypair.fromPublicKey(hostKey).rawPublicKey()))
    return h ? readHost(h as Record<string, unknown>) : undefined
  }

  // ── Hosts ──────────────────────────────────────────────────────────────────

  async registerHost(owner: Keypair, hostKey: Keypair, hardware: string, bond: bigint): Promise<{ id: number; hash: string }> {
    const proof = signHostProof(hostKey, { market: this.id, owner: owner.publicKey(), networkPassphrase: TESTNET.passphrase })
    const args = [address(owner.publicKey()), blob(hostKey.rawPublicKey()), nativeToScVal(hardware, { type: 'string' }), i128(bond), blob(proof)]
    const sent = await invoke(this.server, owner, this.id, 'register_host', args)
    return { id: Number(sent.returnValue), hash: sent.hash }
  }

  setVerified(admin: Keypair, hostId: number, verified: boolean): Promise<SentTx> {
    return invoke(this.server, admin, this.id, 'set_verified', [u32(hostId), nativeToScVal(verified)])
  }

  setActive(owner: Keypair, hostId: number, active: boolean): Promise<SentTx> {
    return invoke(this.server, owner, this.id, 'set_active', [u32(hostId), nativeToScVal(active)])
  }

  bid(hostKey: Keypair, auction: number, hostId: number, bid: SealedBid): Promise<SentTx> {
    return invoke(this.server, hostKey, this.id, 'bid', [u32(auction), u32(hostId), blob(bid.commitment), blob(bid.box)])
  }

  accept(hostKey: Keypair, auction: number): Promise<SentTx> {
    return invoke(this.server, hostKey, this.id, 'accept', [u32(auction)])
  }

  // ── The relay ──────────────────────────────────────────────────────────────

  async open(relay: Keypair, terms: { kind: string; job: string; maxPrice: bigint; maxSeconds: number; window: number }): Promise<{ id: number; hash: string }> {
    const args = [nativeToScVal(terms.kind, { type: 'symbol' }), blob(Buffer.from(terms.job, 'hex')), u64(terms.maxPrice), u32(terms.maxSeconds), u32(terms.window)]
    const sent = await invoke(this.server, relay, this.id, 'open', args)
    return { id: Number(sent.returnValue), hash: sent.hash }
  }

  award(relay: Keypair, auction: number, a: AwardArgs): Promise<SentTx> {
    const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: nativeToScVal(key, { type: 'symbol' }), val })
    const unreadable = a.unreadable.map((u) => xdr.ScVal.scvMap([entry('proof', blob(u.proof)), entry('shared', blob(u.shared)), entry('slot', u32(u.slot))]))
    const args = [u32(auction), u32(a.winner ?? NOBODY), u64(a.price), xdr.ScVal.scvVec(unreadable), a.proof ? blob(a.proof) : xdr.ScVal.scvVoid()]
    return invoke(this.server, relay, this.id, 'award', args)
  }

  complete(relay: Keypair, auction: number, seconds: number): Promise<SentTx> {
    return invoke(this.server, relay, this.id, 'complete', [u32(auction), u32(seconds)])
  }

  closeUnpaid(relay: Keypair, auction: number): Promise<SentTx> {
    return invoke(this.server, relay, this.id, 'close_unpaid', [u32(auction)])
  }

  /** Anyone may send this, once the winner's time to accept is over. */
  forfeit(from: Keypair, auction: number): Promise<SentTx> {
    return invoke(this.server, from, this.id, 'forfeit', [u32(auction)])
  }

  anchorReceipts(relay: Keypair, channel: string, root: Uint8Array, count: number, total: bigint): Promise<SentTx> {
    return invoke(this.server, relay, this.id, 'anchor_receipts', [address(channel), blob(root), u32(count), i128(total)])
  }

  async anchor(channel: string): Promise<{ root: Buffer; count: number; total: bigint; ledger: number } | undefined> {
    const a = (await this.view('anchor', address(channel))) as Record<string, unknown> | null | undefined
    return a ? { root: Buffer.from(bytes(a.root)), count: Number(a.count), total: big(a.total), ledger: Number(a.ledger) } : undefined
  }
}
