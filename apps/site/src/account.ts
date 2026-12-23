import { useCallback, useState } from 'react'
import { Keypair, Networks } from '@stellar/stellar-sdk'
import { friendbot, refusal, TESTNET, type FullJob, type Offer } from '@market/core'
import { HostClient, MarketClient, sponsoredBy, type PostedJob, type Posting } from '@market/sdk'
import { market } from './chain.ts'
import { MARKET, OPERATOR_URL } from './config.ts'

/**
 * Who you are on this site: two testnet accounts with play money, one to put
 * out jobs and one to bid with, made here and kept in this browser only.
 * They are two because nobody can bid for a job of their own.
 *
 * Any script that got into this page could read their keys. That will do for
 * play money and for nothing else, so this makes no accounts on the main
 * network: there, people have to sign with a wallet of their own.
 */
type Side = 'client' | 'host'

interface Kept {
  client?: string
  host?: string
  /** What only you know of your jobs: the full job, and the budget (stroops). A job is also in the market, sealed, in case this gets lost. */
  jobs: Record<number, { full: FullJob; budget: string }>
  /** And of your bids. */
  bids: Record<number, { price: string; time: number }>
}

const PLACE = `market/${MARKET}`

function read(): Kept {
  try {
    return { jobs: {}, bids: {}, ...(JSON.parse(localStorage.getItem(PLACE) ?? '{}') as Partial<Kept>) }
  } catch {
    return { jobs: {}, bids: {} }
  }
}

function write(change: (k: Kept) => void): void {
  const kept = read()
  change(kept)
  localStorage.setItem(PLACE, JSON.stringify(kept))
}

const keyOf = (side: Side): Keypair | undefined => {
  const secret = read()[side]
  return secret ? Keypair.fromSecret(secret) : undefined
}

/** Your account on one side, made and filled with play money the first time. */
async function account(side: Side): Promise<Keypair> {
  const known = keyOf(side)
  if (known) return known
  if (TESTNET.passphrase === Networks.PUBLIC) throw new Error('this page makes accounts for play money only')
  const key = Keypair.random()
  await friendbot(key.publicKey())
  write((k) => (k[side] = key.secret()))
  return key
}

const callerFor = (key: Keypair) => (OPERATOR_URL ? sponsoredBy(OPERATOR_URL, key) : undefined)
const clientOf = (key: Keypair) => new MarketClient({ market, key, caller: callerFor(key) })
const hostOf = (key: Keypair) => new HostClient({ market, key, caller: callerFor(key) })

export const me = {
  address: (side: Side) => keyOf(side)?.publicKey(),
  client: async () => clientOf(await account('client')),
  host: async () => hostOf(await account('host')),
  /** Without making an account: undefined if there is none. */
  hostIfAny: () => {
    const key = keyOf('host')
    return key && hostOf(key)
  },
  clientIfAny: () => {
    const key = keyOf('client')
    return key && clientOf(key)
  },
  job: (id: number) => read().jobs[id],
  bid: (id: number): Offer | undefined => {
    const b = read().bids[id]
    return b && { price: BigInt(b.price), time: b.time }
  },
  jobs: () => Object.keys(read().jobs).map(Number),
  bids: () => Object.keys(read().bids).map(Number),
}

/** Put out a job: over x402 if there is an operator to take it, and with a transaction of your own if not. */
export async function post(p: Posting): Promise<PostedJob & { payment?: { transaction: string } }> {
  const client = await me.client()
  const posted = OPERATOR_URL ? await (await import('@market/sdk/x402')).postOverX402(client, p, { operator: OPERATOR_URL }) : await client.post(p)
  write((k) => (k.jobs[posted.id] = { full: posted.full, budget: String(p.budget) }))
  return posted
}

export async function bid(jobId: number, offer: Offer, standby: boolean): Promise<void> {
  const host = await me.host()
  const job = await market.job(jobId)
  if (OPERATOR_URL) await (await import('@market/sdk/x402')).bidOverX402(host, job, offer, { operator: OPERATOR_URL, standby })
  else await host.bid(job, offer, standby)
  write((k) => (k.bids[jobId] = { price: String(offer.price), time: offer.time }))
}

/** Something you asked for: whether it is under way, and what went wrong. */
export function useAct(): { busy?: string; error?: string; act: (name: string, work: () => Promise<unknown>) => Promise<boolean> } {
  const [state, setState] = useState<{ busy?: string; error?: string }>({})
  const act = useCallback(async (name: string, work: () => Promise<unknown>) => {
    setState({ busy: name })
    try {
      await work()
      setState({})
      return true
    } catch (e) {
      console.warn(e)
      setState({ error: refusal(e) ?? (e instanceof Error ? e.message.split('\n')[0] : String(e)) })
      return false
    }
  }, [])
  return { ...state, act }
}
