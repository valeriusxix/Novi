import {
  Account,
  Address,
  authorizeEntry,
  authorizeInvocation,
  BASE_FEE,
  buildAuthorizationEntryPreimage,
  Contract,
  Keypair,
  Operation,
  rpc,
  scValToNative,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
  hash,
  type Transaction,
} from '@stellar/stellar-sdk'
import { serverUrl, TESTNET, XLM_SAC_TESTNET } from './network.ts'

/** Longest one RPC request may take before it is given up (the SDK's default is no limit). */
export const RPC_TIMEOUT_MS = 15_000

/** Small helpers for sending Soroban transactions with one signer (Node only). */
export function rpcServer(url: string | undefined = TESTNET.rpcUrl, timeout = RPC_TIMEOUT_MS): rpc.Server {
  const u = serverUrl(url?.trim() || TESTNET.rpcUrl)
  return new rpc.Server(u, { allowHttp: u.startsWith('http://'), timeout })
}

export interface SentTx {
  hash: string
  returnValue?: unknown
  ledger?: number
  /** What the network took for it, in stroops. */
  fee?: number
}

/** How long a transaction stays valid after it is built. */
export const TX_VALID_SECONDS = 60

/** Enough to look a transaction up again later: its hash and the time (unix seconds) after which no ledger may take it. */
export interface TxRef {
  hash: string
  maxTime: number
}

/**
 * The transaction did not take effect and never will: the contract or the
 * network refused it, it failed on chain, or its time ran out before a ledger
 * took it. Doing the same thing again with a new transaction is safe.
 */
export class TxRejectedError extends Error {
  constructor(
    message: string,
    readonly hash?: string,
    /**
     * Another transaction may have got in first: it used the account's sequence
     * number, or changed the state that this one was tried out against.
     */
    readonly overtaken?: 'sequence' | 'state',
    /** What the network took for it all the same, in stroops: a transaction that fails on chain is paid for. */
    readonly fee?: number,
  ) {
    super(message)
  }
}

/**
 * The transaction was handed to the network but its outcome could not be
 * learned: it may still have taken effect. Look `tx` up with `txOutcome`
 * before doing the same thing again, or a payment could be made twice.
 */
export class TxUnknownError extends Error {
  constructor(
    readonly tx: TxRef,
    why: string,
  ) {
    super(`transaction ${tx.hash} was sent, but its outcome is not known: ${why}`)
  }
}

/**
 * What became of a transaction.
 * - `success` / `failed`: a ledger took it.
 * - `expired`: no ledger took it in time and none can any more.
 * - `pending`: not seen yet, and it may still be taken.
 * - `unknown`: the RPC's history no longer reaches back to when it was sent.
 */
export type TxOutcome = 'success' | 'failed' | 'expired' | 'pending' | 'unknown'

/** Works out a transaction's fate from one `getTransaction` answer. */
function outcomeOf(res: rpc.Api.GetTransactionResponse, tx: TxRef): TxOutcome {
  if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return 'success'
  if (res.status === rpc.Api.GetTransactionStatus.FAILED) return 'failed'
  // "Not found" only counts if the RPC has every ledger the transaction could be in.
  // (Number(): the RPC sends these times as strings, whatever the SDK's types say.)
  if (Number(res.oldestLedgerCloseTime) > tx.maxTime - TX_VALID_SECONDS) return 'unknown'
  // Close times only go up, so once a ledger closed after maxTime no later one can take it.
  if (Number(res.latestLedgerCloseTime) > tx.maxTime) return 'expired'
  return 'pending'
}

/** Look up a transaction that was sent earlier. */
export async function txOutcome(server: rpc.Server, tx: TxRef): Promise<TxOutcome> {
  return outcomeOf(await server.getTransaction(tx.hash), tx)
}

const feeOf = (res: Partial<Pick<rpc.Api.GetSuccessfulTransactionResponse, 'resultXdr'>>): number | undefined => (res.resultXdr ? Number(res.resultXdr.feeCharged) : undefined)

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * Send a signed transaction and wait until its outcome is certain. If a
 * request fails or the network is busy, the same signed transaction is sent
 * again. That is safe: one signed transaction can take effect only once.
 *
 * Returns once a ledger has taken it. Throws `TxRejectedError` if it certainly
 * had no effect, or `TxUnknownError` if that could not be found out.
 */
export async function submitTx(
  server: rpc.Server,
  tx: Transaction,
  opts: { pollMs?: number; giveUpAfterMs?: number } = {},
): Promise<SentTx> {
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0)
  if (!maxTime) throw new Error('transaction needs a time limit, or its outcome could stay open for ever')
  const ref: TxRef = { hash: Buffer.from(tx.hash()).toString('hex'), maxTime }
  const pollMs = opts.pollMs ?? 1000
  // By then the transaction has expired and a healthy RPC has seen the ledger that proves it.
  const giveUpAt = Date.now() + (opts.giveUpAfterMs ?? (TX_VALID_SECONDS + 30) * 1000)
  let send = true
  let mayHaveArrived = false
  let why = 'no ledger has taken it yet'
  for (;;) {
    if (send) {
      try {
        const sent = await server.sendTransaction(tx)
        if (sent.status === 'PENDING' || sent.status === 'DUPLICATE') send = false
        else if (sent.status === 'ERROR') {
          const code = sent.errorResult?.result.type ?? 'unknown error'
          // Refused before it was ever queued. After an attempt that may have arrived, though, a
          // refusal can just mean "I already have it", so look for it instead of sending on.
          if (!mayHaveArrived) throw new TxRejectedError(`the network refused the transaction: ${code}`, ref.hash, code === 'txBadSeq' ? 'sequence' : undefined)
          send = false
          why = `the network refused a repeat: ${code}`
        } else why = 'the network is busy'
      } catch (e) {
        if (e instanceof TxRejectedError) throw e
        mayHaveArrived = true
        why = reasonOf(e)
      }
    }
    await pause(pollMs)
    let res: rpc.Api.GetTransactionResponse | undefined
    try {
      res = await server.getTransaction(ref.hash)
    } catch (e) {
      why = reasonOf(e)
    }
    if (res) {
      const outcome = outcomeOf(res, ref)
      if (outcome === 'success') {
        const ok = res as rpc.Api.GetSuccessfulTransactionResponse
        readFrom(server, ok.ledger)
        return { hash: ref.hash, returnValue: ok.returnValue ? scValToNative(ok.returnValue) : undefined, ledger: ok.ledger, fee: feeOf(ok) }
      }
      if (outcome === 'failed') throw new TxRejectedError(`transaction ${ref.hash} failed on chain`, ref.hash, 'state', feeOf(res as rpc.Api.GetFailedTransactionResponse))
      if (outcome === 'expired') throw new TxRejectedError(`transaction ${ref.hash} expired before a ledger took it (${why})`, ref.hash)
    }
    if (Date.now() > giveUpAt) throw new TxUnknownError(ref, why)
  }
}

export interface SendOptions {
  passphrase?: string
  /**
   * Called with the transaction's hash after it is signed and before it is
   * sent. Write the hash down here for anything that must not be done twice:
   * after a crash, `txOutcome` tells whether it went through.
   */
  onSigned?: (tx: TxRef) => void | Promise<void>
  /** A Soroban operation is simulated first to get its resources and fee. Classic ones are not. */
  soroban?: boolean
  /** The most a transaction with a Soroban operation may pay in fees, in stroops. Default: whatever the RPC says it takes. */
  maxFee?: number
  /** Ledger entries for operations that take them from the footprint (extending their life). */
  sorobanData?: xdr.SorobanTransactionData
}

/** The ledger of the latest thing we know to have happened, for each connection to an RPC. */
const known = new WeakMap<rpc.Server, number>()

/** What this connection reads from now on is at least as new as this ledger. */
export function readFrom(server: rpc.Server, ledger: unknown): void {
  if (typeof ledger === 'number' && ledger > (known.get(server) ?? 0)) known.set(server, ledger)
}

/**
 * Try a transaction out. A public RPC is several machines, and one can be a
 * few ledgers behind the one that just told us about a transaction. So if the
 * answer is older than that, ask again: whoever posts a job finds it there.
 */
async function simulate(server: rpc.Server, tx: Transaction, pollMs = 1000): Promise<rpc.Api.SimulateTransactionResponse> {
  for (let tries = 1; ; tries++) {
    const sim = await server.simulateTransaction(tx)
    const behind = (known.get(server) ?? 0) - sim.latestLedger
    // Further behind than that, it is not catching up any more, or we were told nonsense.
    if (!(behind > 0 && behind <= 20) || tries >= 20) return sim
    await pause(pollMs)
  }
}

/** Find out a Soroban transaction's resources and fee by running it on the RPC, without sending it. */
async function prepare(server: rpc.Server, tx: Transaction, maxFee = Infinity): Promise<Transaction> {
  const sim = await simulate(server, tx)
  // The contract refuses the call as things stand. Unlike an RPC that does not answer, that is a definite no.
  if (rpc.Api.isSimulationError(sim)) throw new TxRejectedError(`the call was refused before it was sent: ${sim.error}`)
  const ready = rpc.assembleTransaction(tx, sim).build()
  // What it pays is in the transaction itself. The RPC also names a price next to that (`minResourceFee`), which can be another one.
  if (!(Number(ready.fee) <= maxFee)) throw new TxRejectedError(`the call would cost ${ready.fee} stroops in fees, which is more than allowed`)
  return ready
}

/** Build, simulate, sign, send and wait for one Soroban operation (or a classic one, with `soroban: false`). */
export async function sendOp(server: rpc.Server, signer: Keypair, op: xdr.Operation, opts: SendOptions = {}): Promise<SentTx> {
  for (let attempt = 1; ; attempt++) {
    const account = await server.getAccount(signer.publicKey())
    const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: opts.passphrase ?? TESTNET.passphrase })
      .addOperation(op)
      .setTimeout(TX_VALID_SECONDS)
    if (opts.sorobanData) builder.setSorobanData(opts.sorobanData)
    const built = builder.build()
    const tx = opts.soroban === false ? built : await prepare(server, built, opts.maxFee)
    tx.sign(signer)
    await opts.onSigned?.({ hash: Buffer.from(tx.hash()).toString('hex'), maxTime: Number(tx.timeBounds!.maxTime) })
    try {
      return await submitTx(server, tx)
    } catch (e) {
      // Build it again. If the contract now refuses it, trying it out says so, and why.
      // A classic operation does not depend on such a try-out, so if one fails on chain it would fail again.
      const overtaken = e instanceof TxRejectedError && (e.overtaken === 'sequence' || (e.overtaken === 'state' && opts.soroban !== false))
      if (!overtaken || attempt >= 6) throw e
      // Two jobs posted at once want the same number, and one of them has to try again. Not all at the same time.
      await pause(500 + Math.random() * 1000 * attempt)
    }
  }
}

/** Build, sign, send and wait for one classic operation (no simulation step). */
export function sendClassicOp(server: rpc.Server, signer: Keypair, op: xdr.Operation, opts: SendOptions = {}): Promise<SentTx> {
  return sendOp(server, signer, op, { ...opts, soroban: false })
}

/** Ledgers in about 30 days, at 5 seconds a ledger. */
const LEDGERS_30_DAYS = 518_400
/** The most to pay for keeping a contract's code on chain for another month. It goes by the size of the code. */
const MAX_KEEP_FEE = 1_000_000_000

/**
 * Keep a contract and its code on chain for about 30 days from now, if they
 * would go in less than half of that. Anyone may pay for this, and it changes
 * nothing else. Returns undefined if there is time left.
 */
async function keepContract(server: rpc.Server, signer: Keypair, contractId: string): Promise<SentTx | undefined> {
  const instance = new Contract(contractId).getFootprint()
  const { entries, latestLedger } = await server.getLedgerEntries(instance)
  const held = entries[0]?.val.type === 'contractData' ? entries[0].val.contractData.val : undefined
  if (held?.type !== 'scvContractInstance' || held.instance.executable.type !== 'contractExecutableWasm') throw new Error(`there is no contract ${contractId}`)
  const code = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: held.instance.executable.wasmHash }))
  const ends = [entries[0], ...(await server.getLedgerEntries(code)).entries].map((e) => e.liveUntilLedgerSeq ?? 0)
  if (Math.min(...ends) - latestLedger > LEDGERS_30_DAYS / 2) return undefined
  return sendOp(server, signer, Operation.extendFootprintTtl({ extendTo: LEDGERS_30_DAYS }), { maxFee: MAX_KEEP_FEE, sorobanData: new SorobanDataBuilder().setReadOnly([instance, code]).build() })
}

/**
 * Read-only contract call through simulation. The source is only a name to the
 * RPC: the account need not exist, so there is no need to look it up first.
 */
export async function simulateCall(
  server: rpc.Server,
  sourcePublicKey: string,
  contractId: string,
  fn: string,
  args: xdr.ScVal[] = [],
  passphrase = TESTNET.passphrase,
): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(sourcePublicKey, '0'), { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: fn, args }))
    .setTimeout(60)
    .build()
  const sim = await simulate(server, tx)
  if (rpc.Api.isSimulationError(sim)) throw new Error(`simulate ${fn}: ${sim.error}`)
  const retval = sim.result?.retval
  return retval ? scValToNative(retval) : undefined
}

export async function invoke(
  server: rpc.Server,
  signer: Keypair,
  contractId: string,
  fn: string,
  args: xdr.ScVal[] = [],
  opts: SendOptions = {},
): Promise<SentTx> {
  return sendOp(server, signer, Operation.invokeContractFunction({ contract: contractId, function: fn, args }), opts)
}

/** Upload WASM if the network doesn't have it yet. Returns the hex hash and the upload tx (if any). */
export async function uploadWasm(server: rpc.Server, signer: Keypair, wasm: Uint8Array): Promise<{ wasmHash: string; tx?: string }> {
  const wasmHash = Buffer.from(hash(Buffer.from(wasm))).toString('hex')
  try {
    const sent = await sendOp(server, signer, Operation.uploadContractWasm({ wasm }))
    return { wasmHash, tx: sent.hash }
  } catch (e) {
    // Re-uploading the same code is harmless but can fail simulation on some RPCs.
    const msg = e instanceof Error ? e.message : String(e)
    if (/exist/i.test(msg)) return { wasmHash }
    throw e
  }
}

/** Deploy a contract from an uploaded WASM hash, running its constructor. */
export async function deployContract(
  server: rpc.Server,
  signer: Keypair,
  wasmHashHex: string,
  constructorArgs: xdr.ScVal[],
): Promise<{ contractId: string; tx: string }> {
  const salt = Keypair.random().rawPublicKey()
  const op = Operation.createCustomContract({
    address: new Address(signer.publicKey()),
    wasmHash: Buffer.from(wasmHashHex, 'hex'),
    constructorArgs,
    salt,
  })
  const sent = await sendOp(server, signer, op)
  const contractId = String(sent.returnValue)
  if (!contractId.startsWith('C')) throw new Error(`Unexpected deploy result: ${contractId}`)
  return { contractId, tx: sent.hash }
}

/** Fund a testnet account with Friendbot (no-op if it already exists). */
export async function friendbot(publicKey: string): Promise<void> {
  const res = await fetch(`${TESTNET.friendbotUrl}/?addr=${encodeURIComponent(publicKey)}`, { signal: AbortSignal.timeout(60_000) })
  if (res.ok) return
  const body = await res.text()
  if (/already funded|createAccountAlreadyExist|op_already_exists/i.test(body)) return
  throw new Error(`Friendbot failed for ${publicKey}: ${res.status} ${body.slice(0, 200)}`)
}

// ── Who sends a call ─────────────────────────────────────────────────────────

/** A call to a contract: which function, with what. */
export interface Call {
  fn: string
  args: xdr.ScVal[]
  /** The most that may move from the caller's account to the contract with it, in stroops. Default: nothing. */
  pays?: bigint
}

/** Somebody who can make a contract call: with their own transaction, or through somebody who pays the fee. */
export interface Caller {
  /** The account whose authorization the call carries. */
  readonly address: string
  call(server: rpc.Server, contractId: string, call: Call): Promise<SentTx>
}

/** The most that an account lets the network take for one of its own calls, in stroops, whatever the RPC says it costs. */
const MAX_OWN_FEE = 50_000_000

/** Sends its own transactions, one after the other, because each takes the account's next sequence number. */
export class KeyCaller implements Caller {
  private last: Promise<unknown> = Promise.resolve()
  readonly address: string

  constructor(readonly key: Keypair) {
    this.address = key.publicKey()
  }

  call(server: rpc.Server, contractId: string, { fn, args }: Call): Promise<SentTx> {
    return this.inTurn(() => invoke(server, this.key, contractId, fn, args, { maxFee: MAX_OWN_FEE }))
  }

  /** Send a call that this account has signed already. It is the same call as when somebody else sends it, so only one of the two can take effect. */
  sendSigned(server: rpc.Server, contractId: string, call: SignedCall): Promise<SentTx> {
    if (signerOfCall(call) !== this.address) return Promise.reject(new TxRejectedError('the call must be signed by the account that sends it'))
    return this.inTurn(() => sendOp(server, this.key, signedOp(contractId, call), { maxFee: MAX_OWN_FEE }))
  }

  /** Pay for the time that a contract and its code stay on chain, if that is running out (see `keepContract`). */
  keep(server: rpc.Server, contractId: string): Promise<SentTx | undefined> {
    return this.inTurn(() => keepContract(server, this.key, contractId))
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.last.then(work)
    this.last = mine.catch(() => undefined)
    return mine
  }
}

/** A call that somebody else may send: its account's signature is inside, for this call only and not for long. */
export interface SignedCall {
  fn: string
  /** ScVals and SorobanAuthorizationEntries, base64 */
  args: string[]
  auth: string[]
}

/** How long a signed call can be sent, in ledgers: about five minutes. */
const SIGNED_FOR_LEDGERS = 60

/**
 * Sign a call that asks for this account's authorization, for somebody else to send.
 *
 * What there is to sign comes from the RPC, and a signature under something
 * else, such as a transfer to somebody, would be good for that. So anything
 * but this call, with the payment that belongs to it, is refused.
 */
export async function signCall(server: rpc.Server, key: Keypair, contractId: string, { fn, args, pays = 0n }: Call, passphrase = TESTNET.passphrase): Promise<SignedCall> {
  const op = Operation.invokeContractFunction({ contract: contractId, function: fn, args })
  // Some other account's transaction, so that the call has to ask for this one's signature. It need not exist.
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), { fee: BASE_FEE, networkPassphrase: passphrase }).addOperation(op).setTimeout(60).build()
  const sim = await simulate(server, tx)
  if (rpc.Api.isSimulationError(sim)) throw new TxRejectedError(`the call was refused before it was sent: ${sim.error}`)
  const until = sim.latestLedger + SIGNED_FOR_LEDGERS
  const entries = sim.result?.auth ?? []
  const me = key.publicKey()
  if (entries.length > 1) throw new Error(`the RPC asks for more than one signature for "${fn}", so nothing was signed`)
  for (const entry of entries) {
    const { function: root, subInvocations: inside } = entry.rootInvocation
    const paysRight = inside.length === 0 || (inside.length === 1 && isTransfer(inside[0], { from: me, to: contractId, most: pays }))
    if (signerOf(entry) !== me || !isCall(root, contractId, fn, args) || !paysRight) throw new Error(`the RPC asks for a signature under something else than "${fn}", so nothing was signed`)
  }
  const auth = await Promise.all(entries.map((e) => authorizeEntry(e, key, until, passphrase)))
  return { fn, args: args.map((a) => a.toXdr('base64')), auth: auth.map((e) => e.toXdr('base64')) }
}

/**
 * The same without trying the call first, for one that cannot work by itself:
 * a job or a bid whose money comes as an x402 payment. It covers the call
 * itself and nothing it may lead to, so it cannot take money from the account.
 */
export async function signCallUntried(server: rpc.Server, key: Keypair, contractId: string, { fn, args }: Call, passphrase = TESTNET.passphrase): Promise<SignedCall> {
  const { sequence } = await server.getLatestLedger()
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: [],
  })
  const entry = await authorizeInvocation({ signer: key, validUntilLedgerSeq: sequence + SIGNED_FOR_LEDGERS, invocation, publicKey: key.publicKey(), networkPassphrase: passphrase, authV2: false })
  return { fn, args: args.map((a) => a.toXdr('base64')), auth: [entry.toXdr('base64')] }
}

/**
 * Send a call that somebody else signed, and pay the fee for it. The caller
 * decides which contract is called and must check `call.fn`.
 *
 * Every signature inside has to be an account's own, and none of `ours`: an
 * empty list, or one that leaves it to the sender, would have the sender's
 * signature on the transaction count for the call as well.
 */
export async function sendSignedCall(server: rpc.Server, payer: Keypair, contractId: string, call: SignedCall, opts: SendOptions & { ours?: string[] } = {}): Promise<SentTx> {
  const auth = call.auth.map((e) => xdr.SorobanAuthorizationEntry.fromXdr(e, 'base64'))
  const ours = new Set([payer.publicKey(), ...(opts.ours ?? [])])
  if (auth.length === 0 || auth.some((e) => ours.has(signerOf(e) ?? payer.publicKey()))) throw new TxRejectedError('the call must be signed by the account it is for')
  return sendOp(server, payer, signedOp(contractId, call), opts)
}

function signedOp(contractId: string, call: SignedCall): xdr.Operation {
  const auth = call.auth.map((e) => xdr.SorobanAuthorizationEntry.fromXdr(e, 'base64'))
  const args = call.args.map((a) => xdr.ScVal.fromXdr(a, 'base64'))
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: call.fn, args }))
  return Operation.invokeHostFunction({ func, auth })
}

function isCall(f: xdr.SorobanAuthorizedFunction, contractId: string, fn: string, args: xdr.ScVal[]): boolean {
  if (f.type !== 'sorobanAuthorizedFunctionTypeContractFn') return false
  const { contractAddress, functionName, args: given } = f.contractFn
  const same = given.length === args.length && args.every((a, i) => a.toXdr('base64') === given[i].toXdr('base64'))
  return same && functionName.toString() === fn && Address.fromScAddress(contractAddress).toString() === contractId
}

export interface ExpectedTransfer {
  from: string
  to: string
  /** Stroops */
  most: bigint
}

/** Whether this is a transfer of XLM as expected, and nothing besides. */
function isTransfer({ function: f, subInvocations }: xdr.SorobanAuthorizedInvocation, { from, to, most }: ExpectedTransfer): boolean {
  if (subInvocations.length > 0 || f.type !== 'sorobanAuthorizedFunctionTypeContractFn') return false
  const { contractAddress, functionName, args } = f.contractFn
  if (functionName.toString() !== 'transfer' || Address.fromScAddress(contractAddress).toString() !== XLM_SAC_TESTNET) return false
  const [a, b, amount] = args.map((x) => scValToNative(x) as unknown)
  return a === from && b === to && typeof amount === 'bigint' && amount <= most
}

/** The same for what an account is about to sign (a HashIDPreimage, base64). For libraries that sign what the RPC gives them. */
export function signsTransfer(preimage: string, expected: ExpectedTransfer): boolean {
  const p = xdr.HashIdPreimage.fromXdr(preimage, 'base64')
  if (p.type === 'envelopeTypeSorobanAuthorization') return isTransfer(p.sorobanAuthorization.invocation, expected)
  return p.type === 'envelopeTypeSorobanAuthorizationWithAddress' && isTransfer(p.sorobanAuthorizationWithAddress.invocation, expected)
}

/** The account that signed a call for somebody else to send, if it is one account's. */
export function signerOfCall({ auth }: SignedCall): string | undefined {
  try {
    const signers = new Set(auth.map((e) => signerOf(xdr.SorobanAuthorizationEntry.fromXdr(e, 'base64'))))
    return signers.size === 1 ? [...signers][0] : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a signed call has taken effect, whoever sent it. The network keeps a
 * mark for each signature that has counted, for as long as it would be good.
 */
export async function hasCounted(server: rpc.Server, { auth }: SignedCall): Promise<boolean> {
  const marks = auth.map((e) => {
    const { credentials: c } = xdr.SorobanAuthorizationEntry.fromXdr(e, 'base64')
    const given = c.type === 'sorobanCredentialsAddress' ? c.address : c.type === 'sorobanCredentialsAddressV2' ? c.addressV2 : undefined
    if (!given) throw new Error('the call is not signed for somebody else to send')
    const { address: contract, nonce } = given
    return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })), durability: xdr.ContractDataDurability.temporary }))
  })
  return marks.length > 0 && (await server.getLedgerEntries(...marks)).entries.length === marks.length
}

/** A signature that an account really gave for a call. */
export interface CallSignature {
  account: string
  /** The same for the same signature, however it is written down. */
  id: string
  /** The last ledger it is good for. */
  until: number
}

/**
 * Whose signature is under a call to this contract, or undefined if it is
 * nobody's. `signerOfCall` only reads the name there, which anybody can write.
 *
 * It has to be the account's own key. Only the network can tell who else may
 * sign for an account, or what a contract accepts for a signature.
 */
export function signatureOfCall(contractId: string, { fn, args, auth }: SignedCall, passphrase = TESTNET.passphrase): CallSignature | undefined {
  try {
    if (auth.length !== 1) return undefined
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(auth[0], 'base64')
    const { credentials: c, rootInvocation } = entry
    const given = c.type === 'sorobanCredentialsAddress' ? c.address : c.type === 'sorobanCredentialsAddressV2' ? c.addressV2 : undefined
    if (!given || !isCall(rootInvocation.function, contractId, fn, args.map((a) => xdr.ScVal.fromXdr(a, 'base64')))) return undefined
    const key = Keypair.fromPublicKey(Address.fromScAddress(given.address).toString())
    const until = given.signatureExpirationLedger
    const signed = hash(buildAuthorizationEntryPreimage(entry, until, passphrase).toXdr())
    const [by, ...more] = scValToNative(given.signature) as { public_key: Uint8Array; signature: Uint8Array }[]
    if (more.length > 0 || !Buffer.from(by.public_key).equals(Buffer.from(key.rawPublicKey())) || !key.verify(signed, by.signature)) return undefined
    return { account: key.publicKey(), id: `${key.publicKey()} ${Buffer.from(signed).toString('hex')}`, until }
  } catch {
    return undefined
  }
}

/** The account whose signature an entry holds, or undefined if it leaves that to the sender. */
function signerOf({ credentials: c }: xdr.SorobanAuthorizationEntry): string | undefined {
  if (c.type === 'sorobanCredentialsAddress') return Address.fromScAddress(c.address.address).toString()
  if (c.type === 'sorobanCredentialsAddressV2') return Address.fromScAddress(c.addressV2.address).toString()
  return undefined
}

/** Has somebody else (the operator of a market) send its calls and pay their fees. */
export class SponsoredCaller implements Caller {
  readonly address: string

  constructor(
    readonly key: Keypair,
    /** Takes a signed call and answers with what became of it. */
    private readonly pass: (call: SignedCall, server: rpc.Server, contractId: string) => Promise<SentTx>,
  ) {
    this.address = key.publicKey()
  }

  async call(server: rpc.Server, contractId: string, call: Call): Promise<SentTx> {
    const sent = await this.pass(await signCall(server, this.key, contractId, call), server, contractId)
    readFrom(server, sent.ledger)
    return sent
  }
}
