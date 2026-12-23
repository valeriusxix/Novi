import { Address, Contract, Keypair, nativeToScVal, rpc, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk'
import { deployContract, invoke, simulateCall, type SentTx } from './soroban.ts'
import { XLM_SAC_TESTNET } from './network.ts'

/** Ledgers the payee has to close after the payer starts a close (about 10 minutes). */
export const DEFAULT_REFUND_WAIT_LEDGERS = 120

/**
 * Shortest refund wait a relay accepts (about 5 minutes). It needs that long
 * to see a payer's close_start and settle its latest voucher before the
 * payer can take the balance back with refund.
 */
export const MIN_REFUND_WAIT_LEDGERS = 60

export interface ChannelConfig {
  channel: string
  token: string
  from: string
  to: string
  /** Commitment public key as a G... address. */
  commitmentKey: string
  refundWaitingPeriod: number
  withdrawn: bigint
  /** Set once a close has started. From this ledger on the payer can take the balance back. */
  closeEffectiveAtLedger?: number
  /** Hex hash of the wasm the contract runs (undefined if it is not a wasm contract). */
  wasmHash?: string
  /** The ledger this was read at. */
  latestLedger?: number
  /** Last ledger the contract's data stays readable without being extended. */
  liveUntilLedger?: number
}

/** There is no such channel on chain (or it is some other contract), as opposed to the RPC not answering. */
export class ChannelNotFoundError extends Error {}

/**
 * Read a one-way channel's configuration straight from its instance storage.
 * The contract has no getter for the commitment key, and the relay needs it
 * to check vouchers before it runs anything.
 */
export async function readChannel(server: rpc.Server, channel: string): Promise<ChannelConfig> {
  const { entries, latestLedger } = await server.getLedgerEntries(new Contract(channel).getFootprint())
  const entry = entries[0]
  if (!entry) throw new ChannelNotFoundError(`Channel ${channel} not found`)
  const data = entry.val
  if (data.type !== 'contractData' || data.contractData.val.type !== 'scvContractInstance') {
    throw new ChannelNotFoundError(`${channel} is not a contract`)
  }
  const instance = data.contractData.val.instance
  const executable = instance.executable
  const wasmHash = executable.type === 'contractExecutableWasm' ? Buffer.from(executable.wasmHash.toBytes()).toString('hex') : undefined
  const storage = instance.storage ?? []
  const values: Record<string, unknown> = {}
  for (const e of storage) {
    const k = scValToNative(e.key)
    const name = Array.isArray(k) ? String(k[0]) : String(k)
    values[name] = scValToNative(e.val)
  }
  const ck = values.CommitmentKey
  if (!values.Token || !values.From || !values.To || !(ck instanceof Uint8Array)) {
    throw new ChannelNotFoundError(`Contract ${channel} does not look like a payment channel`)
  }
  return {
    channel,
    token: String(values.Token),
    from: String(values.From),
    to: String(values.To),
    commitmentKey: StrKey.encodeEd25519PublicKey(Buffer.from(ck)),
    refundWaitingPeriod: Number(values.RefundWaitingPeriod ?? 0),
    withdrawn: BigInt(String(values.WithdrawnAmount ?? 0)),
    closeEffectiveAtLedger: values.CloseEffectiveAtLedger === undefined ? undefined : Number(values.CloseEffectiveAtLedger),
    wasmHash,
    latestLedger,
    liveUntilLedger: entry.liveUntilLedgerSeq,
  }
}

/** The channel's close has taken effect: no waiting is left, and the payer can take what remains. */
export function closeIsEffective(c: Pick<ChannelConfig, 'closeEffectiveAtLedger' | 'latestLedger'>): boolean {
  return c.closeEffectiveAtLedger !== undefined && (c.latestLedger ?? 0) >= c.closeEffectiveAtLedger
}

export async function channelNumber(server: rpc.Server, source: string, channel: string, fn: 'balance' | 'deposited' | 'withdrawn'): Promise<bigint> {
  return BigInt(String(await simulateCall(server, source, channel, fn)))
}

/**
 * Deploy and fund a one-way channel from `payer` to `payee` in native XLM.
 * The payer's own key signs the per-second commitments.
 */
export async function openChannel(opts: {
  server: rpc.Server
  payer: Keypair
  payee: string
  deposit: bigint
  channelWasmHash: string
  refundWaitLedgers?: number
  token?: string
}): Promise<{ channel: string; tx: string }> {
  const { contractId, tx } = await deployContract(opts.server, opts.payer, opts.channelWasmHash, [
    new Address(opts.token ?? XLM_SAC_TESTNET).toScVal(),
    new Address(opts.payer.publicKey()).toScVal(),
    xdr.ScVal.scvBytes(opts.payer.rawPublicKey()),
    new Address(opts.payee).toScVal(),
    nativeToScVal(opts.deposit, { type: 'i128' }),
    nativeToScVal(opts.refundWaitLedgers ?? DEFAULT_REFUND_WAIT_LEDGERS, { type: 'u32' }),
  ])
  return { channel: contractId, tx }
}

/**
 * The payer's own way out, for when the relay is gone or will not close the
 * channel. `startClose` starts the channel's refund wait; once it is over,
 * `refundChannel` returns the balance to the payer. During the wait the relay
 * can still collect what it holds vouchers for, and nothing more.
 */
export function startClose(server: rpc.Server, payer: Keypair, channel: string): Promise<SentTx> {
  return invoke(server, payer, channel, 'close_start')
}

/** Take the channel's balance back after its close has taken effect. See `startClose`. */
export function refundChannel(server: rpc.Server, payer: Keypair, channel: string): Promise<SentTx> {
  return invoke(server, payer, channel, 'refund')
}

/** The payee withdraws up to `amount` in all, on the payer's voucher. */
export function settleChannel(server: rpc.Server, payee: Keypair, channel: string, amount: bigint, sig: Buffer): Promise<SentTx> {
  return invoke(server, payee, channel, 'settle', [nativeToScVal(amount, { type: 'i128' }), xdr.ScVal.scvBytes(sig)])
}

/** `settleChannel`, and close the channel: the rest goes back to its payer. */
export function closeChannel(server: rpc.Server, payee: Keypair, channel: string, amount: bigint, sig: Buffer): Promise<SentTx> {
  return invoke(server, payee, channel, 'close', [nativeToScVal(amount, { type: 'i128' }), xdr.ScVal.scvBytes(sig)])
}

export type { SentTx }
