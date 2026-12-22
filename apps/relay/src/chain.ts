import { Address, Asset, Keypair, nativeToScVal, Operation, rpc, StrKey, xdr } from '@stellar/stellar-sdk'
import {
  channelNumber,
  extendContractTtl,
  invoke,
  readChannel,
  sendClassicOp,
  simulateCall,
  stroopsToXlm,
  txOutcome,
  type ChannelConfig,
  type SendOptions,
  type TxOutcome,
  type TxRef,
} from '../../../packages/core/src/index.ts'

export interface HostInfo {
  id: number
  owner: string
  /** Host signing key as G... */
  hostKey: string
  pricePerSec: bigint
  hardware: string
  verified: boolean
}

export interface AnchorInfo {
  root: Buffer
  count: number
  total: bigint
}

/** Gets a transaction's hash after it is signed and before it is sent. */
export type OnSigned = NonNullable<SendOptions['onSigned']>

/** Everything the relay needs from the chain. Swapped for a fake in tests. */
export interface RelayChain {
  readChannel(channel: string): Promise<ChannelConfig & { deposited: bigint }>
  activeHosts(): Promise<HostInfo[]>
  /** Doing this twice counts the job twice, so `onSigned` must write the hash down before it is sent. */
  recordJob(hostId: number, seconds: number, paid: bigint, onSigned: OnSigned): Promise<string>
  /** Doing this twice pays twice, so `onSigned` must write the hash down before it is sent. */
  payHost(owner: string, amount: bigint, onSigned: OnSigned): Promise<string>
  /** What became of a transaction that was sent earlier. */
  txOutcome(tx: TxRef): Promise<TxOutcome>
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

export class SorobanChain implements RelayChain {
  constructor(
    private server: rpc.Server,
    private relay: Keypair,
    private registry: string,
  ) {}

  async readChannel(channel: string) {
    const cfg = await readChannel(this.server, channel)
    const deposited = await channelNumber(this.server, this.relay.publicKey(), channel, 'deposited')
    return { ...cfg, deposited }
  }

  async activeHosts(): Promise<HostInfo[]> {
    const list = (await simulateCall(this.server, this.relay.publicKey(), this.registry, 'list_active')) as Record<string, unknown>[]
    return (list ?? []).map((h) => ({
      id: Number(h.id),
      owner: String(h.owner),
      hostKey: StrKey.encodeEd25519PublicKey(Buffer.from(h.host_key as Uint8Array)),
      pricePerSec: BigInt(String(h.price_per_sec)),
      hardware: String(h.hardware),
      verified: Boolean(h.verified),
    }))
  }

  async recordJob(hostId: number, seconds: number, paid: bigint, onSigned: OnSigned) {
    const args = [nativeToScVal(hostId, { type: 'u32' }), nativeToScVal(BigInt(seconds), { type: 'u64' }), nativeToScVal(paid, { type: 'i128' })]
    return (await invoke(this.server, this.relay, this.registry, 'record_job', args, { onSigned })).hash
  }

  async payHost(owner: string, amount: bigint, onSigned: OnSigned) {
    const op = Operation.payment({ destination: owner, asset: Asset.native(), amount: stroopsToXlm(amount) })
    return (await sendClassicOp(this.server, this.relay, op, { onSigned })).hash
  }

  txOutcome(tx: TxRef) {
    return txOutcome(this.server, tx)
  }

  async closeChannel(channel: string, amount: bigint, sig: Buffer) {
    return (await invoke(this.server, this.relay, channel, 'close', [nativeToScVal(amount, { type: 'i128' }), xdr.ScVal.scvBytes(sig)])).hash
  }

  async settleChannel(channel: string, amount: bigint, sig: Buffer) {
    return (await invoke(this.server, this.relay, channel, 'settle', [nativeToScVal(amount, { type: 'i128' }), xdr.ScVal.scvBytes(sig)])).hash
  }

  async anchorReceipts(channel: string, root: Buffer, count: number, total: bigint) {
    const args = [new Address(channel).toScVal(), xdr.ScVal.scvBytes(root), nativeToScVal(count, { type: 'u32' }), nativeToScVal(total, { type: 'i128' })]
    return (await invoke(this.server, this.relay, this.registry, 'anchor_receipts', args)).hash
  }

  async readAnchor(channel: string): Promise<AnchorInfo | undefined> {
    const a = (await simulateCall(this.server, this.relay.publicKey(), this.registry, 'anchor', [new Address(channel).toScVal()])) as
      | { root: Uint8Array; count: number; total: bigint }
      | null
      | undefined
    return a ? { root: Buffer.from(a.root), count: Number(a.count), total: BigInt(String(a.total)) } : undefined
  }

  async extendChannel(channel: string, wasmHash: string) {
    return (await extendContractTtl(this.server, this.relay, channel, wasmHash)).hash
  }
}
