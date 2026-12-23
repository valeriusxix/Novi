import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Address, Keypair, nativeToScVal, rpc, StrKey, xdr } from '@stellar/stellar-sdk'
import { afterAll } from 'vitest'
import {
  auctionTag,
  ChannelNotFoundError,
  hostResultDigest,
  jobHash,
  LocalBeacon,
  resultHash,
  sealBid,
  sealKeyFrom,
  signCommitment,
  TESTNET,
  XLM_SAC_TESTNET,
  TxRejectedError,
  xlmToStroops,
  type Auction,
  type JobOrder,
  type JobSpec,
  type JobStatus,
  type SealedBid,
} from '../../../packages/core/src/index.ts'
import type { AnchorInfo, HostInfo, RelayChain } from './chain.ts'
import type { HostFetch } from './hostFetch.ts'
import { Relay, type RelayOptions } from './relay.ts'

/**
 * What the relay's tests share. The relay talks to a scripted host through
 * `fetchImpl`, and the chain is faked. On it, one host bids in every auction as
 * soon as it opens, and bidding is over right then. Prices are sealed and
 * opened for real. Only the proof is left out (it takes a second): those are
 * checked in packages/prover, in contracts/market and by `npm run local`.
 */

export const PRICE = xlmToStroops('0.01')
export const relayKey = Keypair.random()
export const hostKey = Keypair.random()
export const owner = Keypair.random().publicKey()
export const HOST_URL = 'http://host.test'
export const SPEC: JobSpec = { kind: 'primes', n: 1000 }
export const SALT = '5a'.repeat(32)
/** With one bid, the host is paid the renter's maximum: so jobs in these tests cost PRICE a second. */
export const ORDER: Omit<JobOrder, 'channel'> = { spec: SPEC, salt: SALT, maxPricePerSec: PRICE.toString(), maxSeconds: 60 }

export const MARKET = StrKey.encodeContract(Buffer.alloc(32, 9))
const beacon = new LocalBeacon(0, 3)
const ROUND = 1n
const roundSignature = beacon.signature(ROUND)!
const sealKey = sealKeyFrom(relayKey.rawSecretKey())

/** How the relay in these tests holds auctions. */
export const AUCTIONS: RelayOptions['auctions'] = {
  market: MARKET,
  sealKey,
  beacon: { signature: async () => roundSignature },
  prover: {
    async prove({ slots, maxPrice }) {
      const bids = slots.flatMap((s, slot) => ('opened' in s && s.opened.price <= maxPrice ? [{ slot, price: s.opened.price }] : []))
      const [first, second] = bids.sort((a, b) => Number(a.price - b.price))
      return { winner: first?.slot, price: first ? (second?.price ?? maxPrice) : 0n, proof: new Uint8Array(256) }
    },
  },
}

/** A bid on the fake chain. A broken one cannot be opened. */
export interface FakeBid {
  hostId: number
  price: bigint
  broken?: boolean
}

const sealedBids = new Map<string, SealedBid>()
/** Seal a bid for real. The same one is used again for the same auction id, because sealing takes a while. */
function seal(auction: number, { hostId, price, broken }: FakeBid): SealedBid {
  const id = `${auction}:${hostId}:${price}`
  const bid = sealedBids.get(id) ?? sealBid(price, { tag: auctionTag(MARKET, auction), hostId, round: ROUND }, { relay: sealKey.publicKey, beacon: beacon.info() })
  sealedBids.set(id, bid)
  return broken ? { ...bid, box: bid.box.map((b) => b ^ 1) } : bid
}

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
  const anchors = new Map<string, AnchorInfo & { ledger: number }>()
  const calls: string[] = []
  const auctions: Auction[] = []
  /** What is bid in every auction that opens from now on. At first, host 0 asks for 1 stroop. */
  const bids: FakeBid[] = [{ hostId: 0, price: 1n }]
  const boxes = new Map<string, Uint8Array>()
  /** Whether a host that wins confirms, which it then does at once. */
  const behaviour = { accepts: true }
  let reads = 0
  let hostReads = 0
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
      return [{ id: 0, owner, hostKey: hostKey.publicKey(), hardware: 'test' }]
    },
    async openAuction({ kind, job, maxPrice, maxSeconds }) {
      const id = auctions.length
      const now = Math.floor(Date.now() / 1000)
      const sent = bids.map((bid) => {
        const { commitment, box } = seal(id, bid)
        boxes.set(`${id}:${bid.hostId}`, box)
        return { hostId: bid.hostId, commitment, unreadable: false }
      })
      auctions.push({ id, state: 'open', kind, job, maxPrice, maxSeconds, openedAt: now, closesAt: now, round: ROUND, bids: sent, seconds: 0 })
      return { id, hash: 'tx' }
    },
    async auction(id) {
      if (!auctions[id]) throw new Error('no such auction')
      return { ...auctions[id] }
    },
    async recentAuctions(n) {
      return auctions.slice(-n).reverse()
    },
    async sealed(id, hostId) {
      return boxes.get(`${id}:${hostId}`)
    },
    async award(id, { winner, price, unreadable }) {
      const a = auctions[id]
      if (a.state !== 'open') throw new TxRejectedError('wrong state')
      for (const { slot } of unreadable) a.bids[slot].unreadable = true
      if (winner === undefined) a.state = 'no-winner'
      else Object.assign(a, { state: behaviour.accepts ? 'accepted' : 'awarded', winner: a.bids[winner].hostId, price, acceptBy: a.closesAt + 120 })
      return 'tx'
    },
    async complete(id, seconds) {
      const a = auctions[id]
      if (a.state !== 'awarded' && a.state !== 'accepted') throw new TxRejectedError('wrong state')
      Object.assign(a, { state: 'paid', seconds })
      calls.push(`pay ${a.price! * BigInt(seconds)}`)
      return 'tx'
    },
    async closeUnpaid(id) {
      if (auctions[id].state !== 'accepted') throw new TxRejectedError('wrong state')
      auctions[id].state = 'unpaid'
      calls.push(`unpaid ${id}`)
      return 'tx'
    },
    async forfeit(id) {
      if (auctions[id].state !== 'awarded') throw new TxRejectedError('wrong state')
      auctions[id].state = 'forfeited'
      calls.push(`forfeit ${id}`)
      return 'tx'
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
      anchors.set(id, { root, count, total, ledger: LEDGER })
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
  /** What a client reads of the market contract. */
  const market = { auction: (id: number) => chain.auction(id), anchor: async (id: string) => anchors.get(id) }
  const open = (over: Partial<Cfg> = {}) => {
    const id = newChannel()
    const key = over.key ?? Keypair.random()
    cfgs.set(id, { key, refundWaitingPeriod: 120, withdrawn: 0n, deposited: xlmToStroops('1'), wasmHash: CHANNEL_WASM, ...over })
    return { id, key, cfg: cfgs.get(id)!, market }
  }
  return { chain, market, calls, open, anchors, auctions, bids, behaviour, reads: () => reads, hostReads: () => hostReads }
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
  const hashes = new Map<string, string>()
  return (method, path, body) => {
    if (path === '/auctions') return { json: { ok: true } }
    const starting = method === 'POST' && path === '/jobs'
    const jobId = starting ? String(body!.jobId) : path.match(/^\/jobs\/([\w-]+)/)![1]
    if (method === 'POST') paid.set(jobId, Number(body!.paidSeconds))
    if (starting) hashes.set(jobId, jobHash(body!.spec as JobSpec, String(body!.salt)))
    if (finish) {
      const rh = resultHash(finish.output)
      const sig = Buffer.from(hostKey.sign(hostResultDigest(jobId, hashes.get(jobId)!, rh))).toString('base64')
      return { json: { jobId, state: 'done', paidSeconds: paid.get(jobId), output: finish.output, resultHash: rh, sig } }
    }
    return { json: { jobId, state: 'running', paidSeconds: paid.get(jobId) } }
  }
}

/** A host that remembers its jobs: each runs until `seconds` of it are paid for, or for ever without that. */
export function steadyHost(seconds: (spec: JobSpec) => number = () => Infinity) {
  const jobs = new Map<string, { spec: JobSpec; salt: string; paid: number; state: 'running' | 'done' | 'stopped' }>()
  const outputOf = (spec: JobSpec) => ({ ran: spec })
  const script: HostScript = (method, path, body) => {
    if (path === '/auctions') return { json: { ok: true } }
    const starts = method === 'POST' && path === '/jobs'
    const jobId = starts ? String(body!.jobId) : path.match(/^\/jobs\/([\w-]+)/)![1]
    if (starts) jobs.set(jobId, { spec: body!.spec as JobSpec, salt: String(body!.salt), paid: 0, state: 'running' })
    const job = jobs.get(jobId)
    if (!job) return { status: 404, json: { error: 'unknown job' } }
    if (method === 'POST' && job.state === 'running') job.paid = Number(body!.paidSeconds)
    if (job.state === 'running' && job.paid >= seconds(job.spec)) job.state = 'done'
    const view = { jobId, state: job.state, paidSeconds: job.paid }
    if (job.state !== 'done') return { json: view }
    const rh = resultHash(outputOf(job.spec))
    const sig = Buffer.from(hostKey.sign(hostResultDigest(jobId, jobHash(job.spec, job.salt), rh))).toString('base64')
    return { json: { ...view, output: outputOf(job.spec), resultHash: rh, sig } }
  }
  return { script, jobs, outputOf }
}

/** A relay on a fake chain with one host. Pass `fc` to start another one on the same chain. */
export async function makeRelay(script: { current: HostScript }, opts: Partial<RelayOptions> = {}, fc = fakeChain()) {
  const relay = new Relay({
    key: relayKey,
    chain: fc.chain,
    auctions: AUCTIONS,
    token: XLM_SAC_TESTNET,
    passphrase: TESTNET.passphrase,
    channelWasmHash: CHANNEL_WASM,
    fetchImpl: scriptedFetch(script),
    log: () => undefined,
    ...opts,
  })
  await relay.load()
  await relay.announce(hostKey.publicKey(), HOST_URL)
  return { ...fc, relay }
}

/** Ask for a job, and wait until its auction is over. */
export async function startJob(relay: Relay, channel: string, signer: string | null, order: Partial<typeof ORDER> = {}, client?: string): Promise<JobStatus> {
  let st = await relay.createJob(channel, signer, { ...ORDER, ...order }, client)
  while (st.state === 'bidding') {
    await sleep(1)
    st = await relay.poll(st.jobId, signer)
  }
  return st
}

/** For a host in tests that are not about bidding: it takes any job. */
export const NO_BIDDER = { hint: () => undefined, ranFor: async () => undefined, claim: async () => undefined }

export const voucher = (key: Keypair, channel: string, amount: bigint) => signCommitment(key, channel, amount, TESTNET.passphrase)

const servers: Server[] = []
afterAll(() => servers.forEach((s) => s.close()))

/** Listen on a free port until the test file is done. Returns the URL. */
export const listen = (s: Server) =>
  new Promise<string>((r) => {
    servers.push(s)
    s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`))
  })

/** The market contract as a client sees it when a scripted relay sells jobs: host 0 has won the auction. */
export function scriptedMarket() {
  let auction: Auction | undefined
  return {
    /** What the auctions come to. */
    price: PRICE,
    sell(order: { spec: JobSpec; salt: string; maxPricePerSec: string; maxSeconds: number }) {
      const job = jobHash(order.spec, order.salt)
      auction = { id: 0, state: 'accepted', kind: order.spec.kind, job, maxPrice: BigInt(order.maxPricePerSec), maxSeconds: order.maxSeconds, openedAt: 0, closesAt: 0, round: ROUND, bids: [], winner: 0, price: this.price, seconds: 0 }
    },
    job: () => auction!.job,
    auction: async () => auction!,
    anchor: async () => undefined,
  }
}

/**
 * A fake relay over HTTP whose answers each test scripts. By itself it only says
 * that a channel is new (unless `summary` is false), and puts the job it is asked
 * for on `chain`.
 */
export async function fakeRelay(
  handler: (method: string, path: string, body: Record<string, unknown>) => unknown,
  { infoKey = relayKey.publicKey(), summary = true, chain = scriptedMarket() }: { infoKey?: string; summary?: boolean; chain?: ReturnType<typeof scriptedMarket> } = {},
) {
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/info') return res.end(JSON.stringify({ relay: infoKey }))
    res.setHeader('content-type', 'application/json')
    if (summary && /^\/channels\/\w+$/.test(path)) return res.end(JSON.stringify({ cumulative: '0', receipts: 0, sig: null }))
    const body = text ? JSON.parse(text) : {}
    if (path === '/jobs') chain.sell(body)
    const out = handler(req.method ?? 'GET', path, body) as { __status?: number } | undefined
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
