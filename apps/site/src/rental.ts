import { useCallback, useRef, useState } from 'react'
import type { Keypair } from '@stellar/stellar-sdk'
import { Keypair as Keys } from '@stellar/stellar-sdk'
import { CHANNEL_WASM, friendbot, openChannel, xlmToStroops, type JobSpec, type JobStatus, type MarketConfig } from '../../../packages/core/src/index.ts'
import { MarketClient, type ChannelAudit, type ClosedChannel, type RentResult } from '../../../packages/sdk/src/index.ts'
import { market, server } from './chain.ts'
import { MARKET, RELAY_URL } from './config.ts'

/**
 * Renting from the browser, with the same SDK an agent uses. It makes a
 * testnet account that only this page knows, and forgets it when it closes.
 */

export const DEPOSIT_XLM = '2'

export const JOBS: { id: string; label: string; takes: string; spec: JobSpec }[] = [
  { id: 'primes', label: 'Count the primes below 100 million', takes: 'About a second', spec: { kind: 'primes', n: 100_000_000 } },
  { id: 'hash', label: 'SHA-256 chain, 3 million rounds', takes: 'Several seconds', spec: { kind: 'hash', input: 'market', rounds: 3_000_000 } },
  { id: 'long', label: 'SHA-256 chain, 2 billion rounds', takes: 'Runs until your budget is used up', spec: { kind: 'hash', input: 'market', rounds: 2_000_000_000 } },
  { id: 'generate', label: 'Continue a sentence with a small language model', takes: 'A few seconds', spec: { kind: 'generate', prompt: 'A private market for compute is', maxTokens: 32 } },
]

export type Stage = 'idle' | 'relay' | 'account' | 'channel' | 'order' | 'bidding' | 'running' | 'over' | 'closing' | 'closed'

export interface Rental {
  stage: Stage
  error?: string
  account?: string
  channel?: string
  /** The job on its way, or the last one. */
  status?: JobStatus
  spec?: JobSpec
  results: RentResult[]
  closed?: ClosedChannel
  audit?: ChannelAudit
}

export interface RelayInfo {
  relay: string
  market?: string
  channelWasm?: string
  hostsOnline: number
  generate?: boolean
}

export async function relayInfo(): Promise<RelayInfo> {
  const res = await fetch(`${RELAY_URL}/info`, { signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`the operator’s server answered with status ${res.status}`)
  return (await res.json()) as RelayInfo
}

/** The relay must be the one that the contract names, and take the channel code that this page knows. */
function checkRelay(info: RelayInfo, config: MarketConfig) {
  if (info.relay !== config.relay || info.market !== MARKET) throw new Error('The server that answered is not the operator named in the market contract, so this page sends it nothing.')
  if (info.channelWasm !== CHANNEL_WASM) throw new Error('The operator asks for a payment channel that this page does not know, so it puts no money in one.')
}

export function useRental() {
  const [state, setState] = useState<Rental>({ stage: 'idle', results: [] })
  const session = useRef<{ key: Keypair; client: MarketClient } | null>(null)
  const set = useCallback((part: Partial<Rental>) => setState((s) => ({ ...s, ...part })), [])

  const guard = useCallback(
    async (back: Stage, work: () => Promise<void>) => {
      try {
        await work()
      } catch (e) {
        set({ stage: back, error: e instanceof Error ? e.message : String(e) })
      }
    },
    [set],
  )

  const rent = (spec: JobSpec, terms: { maxPricePerSec: string; maxSeconds: number; maxSpend: string }) =>
    guard(session.current ? 'over' : 'idle', async () => {
      set({ error: undefined, status: undefined, spec })
      if (!session.current) {
        set({ stage: 'relay' })
        const [info, config] = await Promise.all([relayInfo(), market.config()])
        checkRelay(info, config)
        set({ stage: 'account' })
        const key = Keys.random()
        await friendbot(key.publicKey())
        set({ stage: 'channel', account: key.publicKey() })
        const { channel } = await openChannel({ server, payer: key, payee: config.relay, deposit: xlmToStroops(DEPOSIT_XLM), channelWasmHash: CHANNEL_WASM })
        session.current = { key, client: new MarketClient({ relayUrl: RELAY_URL, relayKey: config.relay, channel, key, server, market: MARKET }) }
        set({ channel })
      }
      set({ stage: 'order' })
      const result = await session.current.client.rentCompute(spec, {
        ...terms,
        onStatus: (status) => set({ status, stage: status.state === 'bidding' ? 'bidding' : 'running' }),
      })
      setState((s) => ({ ...s, stage: 'over', results: [...s.results, result] }))
    })

  /** Settle the channel, get what is left back, and check every receipt against the chain. */
  const close = () =>
    guard('over', async () => {
      const { client } = session.current!
      set({ stage: 'closing', error: undefined })
      const closed = await client.close()
      set({ closed })
      const audit = await client.audit()
      set({ stage: 'closed', audit })
    })

  const receipts = () => session.current?.client.receipts ?? []
  return { ...state, rent, close, receipts }
}
