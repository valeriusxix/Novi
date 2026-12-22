import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Address, Keypair, nativeToScVal, rpc, StrKey, xdr } from '@stellar/stellar-sdk'
import { afterAll } from 'vitest'
import {
  ChannelNotFoundError,
  hostResultDigest,
  jobHash,
  resultHash,
  signCommitment,
  TESTNET,
  XLM_SAC_TESTNET,
  xlmToStroops,
  type JobSpec,
  type TxOutcome,
} from '../../../packages/core/src/index.ts'
import type { AnchorInfo, HostInfo, RelayChain } from './chain.ts'
import type { HostFetch } from './hostFetch.ts'
import { Relay } from './relay.ts'

/**
 * What the relay's tests share. The relay talks to a scripted host through
 * `fetchImpl`, and the chain is faked.
 */

export const PRICE = xlmToStroops('0.01')
export const relayKey = Keypair.random()
export const hostKey = Keypair.random()
export const owner = Keypair.random().publicKey()
export const HOST_URL = 'http://host.test'
export const SPEC: JobSpec = { kind: 'primes', n: 1000 }

export const CHANNEL_WASM = 'cd'.repeat(32)
export const RELAY = relayKey.publicKey()
export const newChannel = () => StrKey.encodeContract(randomBytes(32))
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface Cfg {
  key: Keypair
  refundWaitingPeriod: number
  withdrawn: bigint
  deposited: bigint
  closeEffectiveAtLedger?: number
  wasmHash?: string
  liveUntilLedger?: number
}

/** The ledger the fake chain is at. */
export const LEDGER = 1000

export function fakeChain() {
  const cfgs = new Map<string, Cfg>()
  const anchors = new Map<string, AnchorInfo>()
  const calls: string[] = []
  /** What became of each payout transaction. One that is missing never reached the chain. */
  const outcomes = new Map<string, TxOutcome>()
  let reads = 0
  let hostReads = 0
  let txs = 0
  const chain: RelayChain = {
    async readChannel(id) {
      reads++
      const c = cfgs.get(id)
      if (!c) throw new ChannelNotFoundError(`Channel ${id} not found`)
      return {
        channel: id,
        token: XLM_SAC_TESTNET,
        from: c.key.publicKey(),
        to: relayKey.publicKey(),
        commitmentKey: c.key.publicKey(),
        refundWaitingPeriod: c.refundWaitingPeriod,
        withdrawn: c.withdrawn,
        deposited: c.deposited,
        closeEffectiveAtLedger: c.closeEffectiveAtLedger,
        wasmHash: c.wasmHash,
        latestLedger: LEDGER,
        liveUntilLedger: c.liveUntilLedger,
      }
    },
    async activeHosts(): Promise<HostInfo[]> {
      hostReads++
      return [{ id: 0, owner, hostKey: hostKey.publicKey(), pricePerSec: PRICE, hardware: 'test', verified: true }]
    },
    async recordJob(hostId, seconds, paid, onSigned) {
      const hash = `tx-${++txs}`
      await onSigned({ hash, maxTime: 0 })
      calls.push(`record ${hostId} ${seconds} ${paid}`)
      outcomes.set(hash, 'success')
      return hash
    },
    async payHost(_to, amount, onSigned) {
      const hash = `tx-${++txs}`
      await onSigned({ hash, maxTime: 0 })
      calls.push(`pay ${amount}`)
      outcomes.set(hash, 'success')
      return hash
    },
    async txOutcome({ hash }) {
      return outcomes.get(hash) ?? 'expired'
    },
    async closeChannel(id, amount) {
      calls.push(`close ${amount}`)
      const c = cfgs.get(id)!
      if (amount > c.withdrawn) c.withdrawn = amount
      c.closeEffectiveAtLedger ??= LEDGER
      c.deposited = c.withdrawn // the rest went back to the payer
      return 'tx'
    },
    async settleChannel(id, amount) {
      calls.push(`settle ${id} ${amount}`)
      const c = cfgs.get(id)!
      if (amount > c.withdrawn) c.withdrawn = amount
      return 'tx'
    },
    async anchorReceipts(id, root, count, total) {
      calls.push(`anchor ${count} ${total}`)
      anchors.set(id, { root, count, total })
      return 'tx'
    },
    async readAnchor(id) {
      return anchors.get(id)
    },
    async extendChannel(id) {
      calls.push(`extend ${id}`)
      return 'tx'
    },
  }
  const open = (over: Partial<Cfg> = {}) => {
    const id = newChannel()
    const key = over.key ?? Keypair.random()
    cfgs.set(id, { key, refundWaitingPeriod: 120, withdrawn: 0n, deposited: xlmToStroops('1'), wasmHash: CHANNEL_WASM, ...over })
    return { id, key, cfg: cfgs.get(id)! }
  }
  return { chain, calls, open, anchors, outcomes, reads: () => reads, hostReads: () => hostReads }
}

export type HostReply = { status?: number; json?: unknown; hang?: boolean }
export type HostScript = (method: string, path: string, body: Record<string, unknown> | undefined) => HostReply | Promise<HostReply>

/** A `fetch` that hands relay -> host calls to a script instead of the network. */
export function scriptedFetch(script: { current: HostScript }): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url))
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    const reply = await script.current(init?.method ?? 'GET', u.pathname, body)
    if (reply.hang) {
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal
        if (!signal) return
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')))
      })
    }
    return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

/** A host that behaves: running while paid, done with a good signature when asked. */
export function honestHost(paid: Map<string, number>, finish?: { output: unknown }): HostScript {
  return (method, path, body) => {
    const starting = method === 'POST' && path === '/jobs'
    const jobId = starting ? String(body!.jobId) : path.match(/^\/jobs\/([\w-]+)/)![1]
    if (method === 'POST') paid.set(jobId, Number(body!.paidSeconds))
    if (finish) {
      const rh = resultHash(finish.output)
      const sig = Buffer.from(hostKey.sign(hostResultDigest(jobId, jobHash(SPEC), rh))).toString('base64')
      return { json: { jobId, state: 'done', paidSeconds: paid.get(jobId), output: finish.output, resultHash: rh, sig } }
    }
    return { json: { jobId, state: 'running', paidSeconds: paid.get(jobId) } }
  }
}

/** A host that remembers its jobs: each runs until `seconds` of it are paid for, or for ever without that. */
export function steadyHost(seconds: (spec: JobSpec) => number = () => Infinity) {
  const jobs = new Map<string, { spec: JobSpec; paid: number; state: 'running' | 'done' | 'stopped' }>()
  const outputOf = (spec: JobSpec) => ({ ran: spec })
  const script: HostScript = (method, path, body) => {
    const starts = method === 'POST' && path === '/jobs'
    const jobId = starts ? String(body!.jobId) : path.match(/^\/jobs\/([\w-]+)/)![1]
    if (starts) jobs.set(jobId, { spec: body!.spec as JobSpec, paid: 0, state: 'running' })
    const job = jobs.get(jobId)
    if (!job) return { status: 404, json: { error: 'unknown job' } }
    if (method === 'POST' && job.state === 'running') job.paid = Number(body!.paidSeconds)
    if (job.state === 'running' && job.paid >= seconds(job.spec)) job.state = 'done'
    const view = { jobId, state: job.state, paidSeconds: job.paid }
    if (job.state !== 'done') return { json: view }
    const rh = resultHash(outputOf(job.spec))
    const sig = Buffer.from(hostKey.sign(hostResultDigest(jobId, jobHash(job.spec), rh))).toString('base64')
    return { json: { ...view, output: outputOf(job.spec), resultHash: rh, sig } }
  }
  return { script, jobs, outputOf }
}

/** A relay on a fake chain with one host. Pass `fc` to start another one on the same chain. */
export async function makeRelay(script: { current: HostScript }, opts: Partial<ConstructorParameters<typeof Relay>[0]> = {}, fc = fakeChain()) {
  const relay = new Relay({
    key: relayKey,
    chain: fc.chain,
    token: XLM_SAC_TESTNET,
    passphrase: TESTNET.passphrase,
    channelWasmHash: CHANNEL_WASM,
    fetchImpl: scriptedFetch(script),
    log: () => undefined,
    ...opts,
  })
  await relay.load()
  await relay.announce(hostKey.publicKey(), HOST_URL)
  return { relay, ...fc }
}

export const voucher = (key: Keypair, channel: string, amount: bigint) => signCommitment(key, channel, amount, TESTNET.passphrase)

const servers: Server[] = []
afterAll(() => servers.forEach((s) => s.close()))

/** Listen on a free port until the test file is done. Returns the URL. */
export const listen = (s: Server) =>
  new Promise<string>((r) => {
    servers.push(s)
    s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`))
  })

/** A fake relay over HTTP whose answers each test scripts. */
export async function fakeRelay(handler: (method: string, path: string, body: Record<string, unknown>) => unknown, infoKey = relayKey.publicKey()) {
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/info') return res.end(JSON.stringify({ relay: infoKey }))
    res.setHeader('content-type', 'application/json')
    const out = handler(req.method ?? 'GET', path, text ? JSON.parse(text) : {}) as { __status?: number } | undefined
    if (out?.__status) res.statusCode = out.__status
    res.end(JSON.stringify(out))
  })
  return listen(srv)
}

/** An rpc.Server stand-in that holds one channel contract with this `withdrawn`. */
export function fakeRpc(channel: string, key: Keypair, withdrawn: bigint, wasmHash?: string): rpc.Server {
  const storage = (
    [
      ['Token', new Address(XLM_SAC_TESTNET).toScVal()],
      ['From', new Address(key.publicKey()).toScVal()],
      ['To', new Address(relayKey.publicKey()).toScVal()],
      ['CommitmentKey', xdr.ScVal.scvBytes(key.rawPublicKey())],
      ['RefundWaitingPeriod', nativeToScVal(120, { type: 'u32' })],
      ['WithdrawnAmount', nativeToScVal(withdrawn, { type: 'i128' })],
    ] as const
  ).map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(k)]), val: v }))
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(channel).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: wasmHash
            ? xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHash, 'hex'))
            : xdr.ContractExecutable.contractExecutableStellarAsset(),
          storage,
        }),
      ),
    }),
  )
  return { getLedgerEntries: async () => ({ entries: [{ val, liveUntilLedgerSeq: 9_000 }], latestLedger: 1_000 }) } as unknown as rpc.Server
}
