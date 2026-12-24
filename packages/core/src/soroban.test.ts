import { Account, Address, Asset, Keypair, nativeToScVal, Networks, Operation, rpc, SorobanDataBuilder, StrKey, TransactionBuilder, xdr, type Transaction } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import {
  invoke,
  KeyCaller,
  readFrom,
  rpcServer,
  sendClassicOp,
  signatureOfCall,
  signCall,
  signerOfCall,
  simulateCall,
  submitTx,
  txOutcome,
  TX_VALID_SECONDS,
  TxRejectedError,
  TxUnknownError,
  XLM_SAC_TESTNET,
  type Call,
  type TxRef,
} from './index.ts'

const key = Keypair.random()
const payment = Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: '1' })
const now = () => Math.floor(Date.now() / 1000)

function signedTx(): Transaction {
  const tx = new TransactionBuilder(new Account(key.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(payment)
    .setTimeout(TX_VALID_SECONDS)
    .build()
  tx.sign(key)
  return tx
}

type Sent = 'PENDING' | 'DUPLICATE' | 'TRY_AGAIN_LATER' | 'network error' | { error: string }
type Found = 'SUCCESS' | 'FAILED' | 'NOT_FOUND' | 'expired' | 'forgotten' | 'network error'

/** An RPC whose answers follow a script (the last one repeats), and which records what it was sent. */
function fakeRpc(sends: Sent[], finds: Found[]) {
  const sent: string[] = []
  const looked: string[] = []
  const next = <T,>(list: T[], used: number): T => list[Math.min(used, list.length - 1)]
  const server = {
    getAccount: async () => new Account(key.publicKey(), String(sent.length)),
    async sendTransaction(tx: Transaction) {
      const reply = next(sends, sent.length)
      sent.push(Buffer.from(tx.hash()).toString('hex'))
      if (reply === 'network error') throw new Error('socket hang up')
      if (typeof reply === 'object') return { status: 'ERROR', hash: sent.at(-1), errorResult: { result: { type: reply.error } } }
      return { status: reply, hash: sent.at(-1) }
    },
    async getTransaction(hash: string) {
      const reply = next(finds, looked.length)
      looked.push(hash)
      if (reply === 'network error') throw new Error('socket hang up')
      // The RPC sends times as strings.
      const range = { oldestLedgerCloseTime: String(now() - 86_400), latestLedgerCloseTime: String(now()) }
      if (reply === 'expired') return { status: rpc.Api.GetTransactionStatus.NOT_FOUND, ...range, latestLedgerCloseTime: String(now() + 3600) }
      if (reply === 'forgotten') {
        return { status: rpc.Api.GetTransactionStatus.NOT_FOUND, oldestLedgerCloseTime: String(now() + 7200), latestLedgerCloseTime: String(now() + 9000) }
      }
      return { status: reply, ledger: 7, ...range }
    },
  }
  return { server: server as unknown as rpc.Server, sent, looked }
}

describe('sending a transaction', () => {
  it('returns once a ledger has taken it', async () => {
    const f = fakeRpc(['PENDING'], ['NOT_FOUND', 'SUCCESS'])
    const tx = signedTx()
    await expect(submitTx(f.server, tx, { pollMs: 1 })).resolves.toMatchObject({ ledger: 7, hash: Buffer.from(tx.hash()).toString('hex') })
    expect(f.sent).toHaveLength(1)
  })

  it('sends the same transaction again when the network is busy or a request fails, never a new one', async () => {
    const f = fakeRpc(['TRY_AGAIN_LATER', 'network error', 'DUPLICATE'], ['network error', 'NOT_FOUND', 'NOT_FOUND', 'SUCCESS'])
    await submitTx(f.server, signedTx(), { pollMs: 1 })
    expect(f.sent).toHaveLength(3)
    expect(new Set(f.sent).size).toBe(1)
  })

  it('finds a transaction that went through although every answer to sending it was lost or a refusal', async () => {
    const f = fakeRpc(['network error', { error: 'txBadSeq' }], ['NOT_FOUND', 'NOT_FOUND', 'SUCCESS'])
    await expect(submitTx(f.server, signedTx(), { pollMs: 1 })).resolves.toMatchObject({ ledger: 7 })
  })

  it('says for certain that nothing happened when it was refused, failed or expired', async () => {
    await expect(submitTx(fakeRpc([{ error: 'txInsufficientBalance' }], ['NOT_FOUND']).server, signedTx(), { pollMs: 1 })).rejects.toThrow(TxRejectedError)
    await expect(submitTx(fakeRpc(['PENDING'], ['FAILED']).server, signedTx(), { pollMs: 1 })).rejects.toThrow(TxRejectedError)
    await expect(submitTx(fakeRpc(['PENDING'], ['NOT_FOUND', 'expired']).server, signedTx(), { pollMs: 1 })).rejects.toThrow(/expired before a ledger took it/)
  })

  it('says it does not know, and which transaction to look for, when it cannot find out', async () => {
    const tx = signedTx()
    const err = await submitTx(fakeRpc(['PENDING'], ['network error']).server, tx, { pollMs: 1, giveUpAfterMs: 20 }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TxUnknownError)
    expect((err as TxUnknownError).tx).toEqual({ hash: Buffer.from(tx.hash()).toString('hex'), maxTime: Number(tx.timeBounds!.maxTime) })
  })

  it('refuses to send a transaction with no time limit, whose outcome could stay open for ever', async () => {
    const tx = new TransactionBuilder(new Account(key.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(payment).setTimeout(0).build()
    await expect(submitTx(fakeRpc(['PENDING'], ['SUCCESS']).server, tx, { pollMs: 1 })).rejects.toThrow(/time limit/)
  })

  it('builds a new transaction only when the old one was refused for its sequence number, and reports each hash before sending', async () => {
    const f = fakeRpc([{ error: 'txBadSeq' }, 'PENDING'], ['SUCCESS'])
    const signed: TxRef[] = []
    const seen: number[] = []
    const res = await sendClassicOp(f.server, key, payment, {
      onSigned: (tx) => {
        signed.push(tx)
        seen.push(f.sent.length)
      },
    })
    expect(f.sent).toEqual(signed.map((t) => t.hash))
    expect(new Set(f.sent).size).toBe(2)
    expect(seen).toEqual([0, 1]) // each hash was known before that transaction was sent
    expect(res.hash).toBe(f.sent[1])
  }, 15_000)
})

describe('looking a transaction up later', () => {
  const ref: TxRef = { hash: 'ab'.repeat(32), maxTime: now() + 30 }
  const outcome = (found: Found) => txOutcome(fakeRpc(['PENDING'], [found]).server, ref)

  it('tells what became of it', async () => {
    expect(await outcome('SUCCESS')).toBe('success')
    expect(await outcome('FAILED')).toBe('failed')
    expect(await outcome('expired')).toBe('expired')
    expect(await outcome('NOT_FOUND')).toBe('pending')
  })

  it('does not take "not found" for "never happened" once the RPC has forgotten that time', async () => {
    expect(await outcome('forgotten')).toBe('unknown')
  })
})

describe('contract data', () => {
  const contract = StrKey.encodeContract(Buffer.alloc(32, 7))

  function sorobanData(tx: Transaction): xdr.SorobanTransactionData {
    const envelope = tx.toEnvelope()
    if (envelope.type !== 'envelopeTypeTx' || envelope.value.tx.ext.type !== 'sorobanData') throw new Error('no footprint')
    return envelope.value.tx.ext.value
  }

  it('is kept on chain with its code, once there are less than two weeks left', async () => {
    const f = fakeRpc(['PENDING'], ['SUCCESS'])
    const built: Transaction[] = []
    const hash = Buffer.alloc(32, 0xab)
    let left = 300_000
    const instance = new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(hash), storage: null })),
    })
    Object.assign(f.server, {
      getLedgerEntries: async (k: xdr.LedgerKey) => ({ latestLedger: 1000, entries: [{ key: k, val: xdr.LedgerEntryData.contractData(instance), liveUntilLedgerSeq: k.type === 'contractCode' ? 1000 + left : 900_000 }] }),
      simulateTransaction: async (tx: Transaction) => {
        built.push(tx)
        return { id: '1', latestLedger: 1, events: [], _parsed: true, minResourceFee: '250000000', transactionData: new SorobanDataBuilder(sorobanData(tx)) }
      },
    })
    const caller = new KeyCaller(key)
    expect(await caller.keep(f.server, contract)).toBeUndefined()
    expect(built).toEqual([])
    left = 200_000
    expect((await caller.keep(f.server, contract))?.hash).toBe(f.sent[0])
    expect(built[0].operations[0]).toMatchObject({ type: 'extendFootprintTtl', extendTo: 518_400 })
    const [first, second] = sorobanData(built[0]).resources.footprint.readOnly
    expect(first.type).toBe('contractData')
    expect(second.type).toBe('contractCode')
    expect(Buffer.from(second.toXdr()).includes(hash)).toBe(true)
  })

  it('is never read as it was before the last thing we did', async () => {
    const f = fakeRpc(['PENDING'], ['SUCCESS']) // in ledger 7
    const answers = [5, 6, 7]
    const asked: number[] = []
    const simulateTransaction = async () => {
      const latestLedger = answers[Math.min(asked.length, answers.length - 1)]
      asked.push(latestLedger)
      return { id: '1', latestLedger, events: [], _parsed: true, transactionData: {}, result: { auth: [], retval: nativeToScVal(latestLedger, { type: 'u32' }) } }
    }
    Object.assign(f.server, { simulateTransaction })
    const read = () => simulateCall(f.server, key.publicKey(), contract, 'count')
    expect(await read()).toBe(5) // nothing was done yet, so any answer will do
    await submitTx(f.server, signedTx(), { pollMs: 1 })
    expect(await read()).toBe(7)
    expect(asked).toEqual([5, 6, 7])
    readFrom(f.server, 1_000_000) // nonsense does not hold anybody up
    expect(await read()).toBe(7)
    expect(asked).toHaveLength(4)
  })

  it('a call the contract refuses is a definite no, and is never sent', async () => {
    const f = fakeRpc(['PENDING'], ['SUCCESS'])
    Object.assign(f.server, { simulateTransaction: async () => ({ id: '1', latestLedger: 1, events: [], _parsed: true, error: 'HostError: Error(Contract, #4)' }) })
    const err = await invoke(f.server, key, contract, 'close_start').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TxRejectedError)
    expect((err as Error).message).toContain('Error(Contract, #4)')
    expect(f.sent).toEqual([])
  })

  it('costs no more than is allowed, whatever the RPC says that it costs', async () => {
    // The fee is in two places of the answer. The transaction pays the second one.
    const costs = async (said: string, charged: number) => {
      const f = fakeRpc(['PENDING'], ['SUCCESS'])
      const transactionData = new SorobanDataBuilder().setResourceFee(charged)
      Object.assign(f.server, { simulateTransaction: async () => ({ id: '1', latestLedger: 1, events: [], _parsed: true, minResourceFee: said, transactionData, result: { auth: [], retval: xdr.ScVal.scvVoid() } }) })
      const outcome = await invoke(f.server, key, contract, 'close_start', [], { maxFee: 5000 }).then(() => 'sent', (e: unknown) => e)
      return { outcome, sent: f.sent.length }
    }
    expect(await costs('1000', 1000)).toEqual({ outcome: 'sent', sent: 1 })
    for (const [said, charged] of [['1000', 4_000_000_000], ['nonsense', 6000], ['6000', 6000]] as const) {
      const { outcome, sent } = await costs(said, charged)
      expect(outcome).toBeInstanceOf(TxRejectedError)
      expect(String(outcome)).toContain('more than allowed')
      expect(sent).toBe(0)
    }
  })
})

describe('what an account signs for somebody else to send', () => {
  const [market, other] = [7, 9].map((n) => StrKey.encodeContract(Buffer.alloc(32, n)))
  const me = key.publicKey()
  const num = (n: bigint) => nativeToScVal(n, { type: 'i128' })
  const who = (a: string) => new Address(a).toScVal()
  const call: Call = { fn: 'bid', args: [num(5n)], pays: 100n }

  const invocation = (contract: string, fn: string, args: xdr.ScVal[], inside: xdr.SorobanAuthorizedInvocation[] = []) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })),
      subInvocations: inside,
    })
  const transfer = (from: string, to: string, amount: bigint, token = XLM_SAC_TESTNET, inside: xdr.SorobanAuthorizedInvocation[] = []) => invocation(token, 'transfer', [who(from), who(to), num(amount)], inside)
  const entry = (rootInvocation: xdr.SorobanAuthorizedInvocation, signer = me) =>
    new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({ address: new Address(signer).toScAddress(), nonce: 1n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() })),
      rootInvocation,
    })
  /** Sign the call with an RPC that asks for these signatures. */
  const asked = (...auth: xdr.SorobanAuthorizationEntry[]) => {
    const simulateTransaction = async () => ({ id: '1', latestLedger: 1, events: [], _parsed: true, transactionData: {}, result: { auth, retval: xdr.ScVal.scvVoid() } })
    return signCall({ simulateTransaction } as unknown as rpc.Server, key, market, call)
  }

  it('is the call it wants, and the payment that belongs to it', async () => {
    const right = [invocation(market, 'bid', call.args), invocation(market, 'bid', call.args, [transfer(me, market, 100n)]), invocation(market, 'bid', call.args, [transfer(me, market, 40n)])]
    for (const inv of right) {
      const signed = await asked(entry(inv))
      expect(signed.auth).toHaveLength(1)
      expect(signerOfCall(signed)).toBe(me)
      expect(signatureOfCall(market, signed)).toMatchObject({ account: me, until: 61 })
      expect(signatureOfCall(other, signed)).toBeUndefined()
      expect(signatureOfCall(market, signed, Networks.PUBLIC)).toBeUndefined()
    }
  })

  it('is nothing else, whatever the RPC says there is to sign', async () => {
    const thief = Keypair.random().publicKey()
    const bid = (...inside: xdr.SorobanAuthorizedInvocation[]) => invocation(market, 'bid', call.args, inside)
    const wrong: Record<string, xdr.SorobanAuthorizationEntry[]> = {
      'a transfer to somebody': [entry(transfer(me, thief, 1n))],
      'the call and a transfer next to it': [entry(bid()), entry(transfer(me, thief, 1n))],
      'the call twice': [entry(bid()), entry(bid())],
      'another contract': [entry(invocation(other, 'bid', call.args))],
      'another function': [entry(invocation(market, 'withdraw', call.args))],
      'other arguments': [entry(invocation(market, 'bid', [num(6n)]))],
      'more arguments': [entry(invocation(market, 'bid', [...call.args, num(6n)]))],
      'a payment to somebody else': [entry(bid(transfer(me, thief, 100n)))],
      'a larger payment': [entry(bid(transfer(me, market, 101n)))],
      'a payment in another token': [entry(bid(transfer(me, market, 100n, other)))],
      'two payments': [entry(bid(transfer(me, market, 50n), transfer(me, market, 50n)))],
      'something inside the payment': [entry(bid(transfer(me, market, 100n, XLM_SAC_TESTNET, [transfer(me, thief, 1n)])))],
      'somebody else’s signature': [entry(bid(), thief)],
    }
    for (const [what, auth] of Object.entries(wrong)) await expect(asked(...auth), what).rejects.toThrow('nothing was signed')
  })

  it('only over a connection that nobody can listen in on', () => {
    for (const url of ['http://soroban.example', 'http://localhost.example', 'http://127.0.0.1.example:8000', 'ftp://127.0.0.1']) expect(() => rpcServer(url), url).toThrow(/has to start with https/)
    for (const url of ['https://soroban.example', 'http://127.0.0.1:8000', 'http://localhost:8000/rpc', 'http://[::1]:8000']) expect(() => rpcServer(url), url).not.toThrow()
  })
})
