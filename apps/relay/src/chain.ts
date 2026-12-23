import { rpc, type Keypair } from '@stellar/stellar-sdk'
import {
  channelNumber,
  closeChannel,
  extendContractTtl,
  MarketContract,
  readChannel,
  settleChannel,
  type Auction,
  type AwardArgs,
  type ChannelConfig,
  type MarketHost,
} from '../../../packages/core/src/index.ts'

/** What the relay needs to know about a host. */
export type HostInfo = Pick<MarketHost, 'id' | 'owner' | 'hostKey' | 'hardware'>

export interface AnchorInfo {
  root: Buffer
  count: number
  total: bigint
}

export interface AuctionTerms {
  kind: string
  /** Salted hash of the job, hex. */
  job: string
  maxPrice: bigint
  maxSeconds: number
  /** Seconds that bidding stays open. */
  window: number
}

/** Everything the relay needs from the chain. Calls that send a transaction return its hash. Swapped for a fake in tests. */
export interface RelayChain {
  readChannel(channel: string): Promise<ChannelConfig & { deposited: bigint }>
  /** Verified hosts that take part right now. */
  activeHosts(): Promise<HostInfo[]>

  openAuction(terms: AuctionTerms): Promise<{ id: number; hash: string }>
  auction(id: number): Promise<Auction>
  recentAuctions(n: number): Promise<Auction[]>
  sealed(auction: number, hostId: number): Promise<Uint8Array | undefined>
  award(auction: number, args: AwardArgs): Promise<string>
  /** Pay the host for a job. The contract does this once at most for an auction. */
  complete(auction: number, seconds: number): Promise<string>
  closeUnpaid(auction: number): Promise<string>
  forfeit(auction: number): Promise<string>

  /** Collect up to `amount`, close the channel and return the rest to its payer. Harmless to repeat. */
  closeChannel(channel: string, amount: bigint, sig: Buffer): Promise<string>
  /** Collect up to `amount` without closing. Harmless to repeat. */
  settleChannel(channel: string, amount: bigint, sig: Buffer): Promise<string>
  anchorReceipts(channel: string, root: Buffer, count: number, total: bigint): Promise<string>
  /** The receipts anchored for a channel so far, if any. */
  readAnchor(channel: string): Promise<AnchorInfo | undefined>
  /** Keep a channel's contract from expiring for about 30 more days. */
  extendChannel(channel: string, wasmHash: string): Promise<string>
}

const hashOf = async (sent: Promise<{ hash: string }>) => (await sent).hash

export class SorobanChain implements RelayChain {
  constructor(
    private server: rpc.Server,
    private relay: Keypair,
    readonly market: MarketContract,
  ) {}

  async readChannel(channel: string) {
    const cfg = await readChannel(this.server, channel)
    const deposited = await channelNumber(this.server, this.relay.publicKey(), channel, 'deposited')
    return { ...cfg, deposited }
  }

  activeHosts = () => this.market.hosts()

  openAuction = (terms: AuctionTerms) => this.market.open(this.relay, terms)
  auction = (id: number) => this.market.auction(id)
  recentAuctions = (n: number) => this.market.recent(n)
  sealed = (auction: number, hostId: number) => this.market.sealed(auction, hostId)
  award = (auction: number, args: AwardArgs) => hashOf(this.market.award(this.relay, auction, args))
  complete = (auction: number, seconds: number) => hashOf(this.market.complete(this.relay, auction, seconds))
  closeUnpaid = (auction: number) => hashOf(this.market.closeUnpaid(this.relay, auction))
  forfeit = (auction: number) => hashOf(this.market.forfeit(this.relay, auction))

  closeChannel = (channel: string, amount: bigint, sig: Buffer) => hashOf(closeChannel(this.server, this.relay, channel, amount, sig))
  settleChannel = (channel: string, amount: bigint, sig: Buffer) => hashOf(settleChannel(this.server, this.relay, channel, amount, sig))
  anchorReceipts = (channel: string, root: Buffer, count: number, total: bigint) => hashOf(this.market.anchorReceipts(this.relay, channel, root, count, total))
  readAnchor = (channel: string) => this.market.anchor(channel)
  extendChannel = (channel: string, wasmHash: string) => hashOf(extendContractTtl(this.server, this.relay, channel, wasmHash))
}
