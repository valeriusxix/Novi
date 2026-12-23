import { useEffect, useRef, useState } from 'react'
import { nativeToScVal, scValToNative } from '@stellar/stellar-sdk'
import { MarketContract, rpcServer, type Auction, type MarketHost } from '../../../packages/core/src/index.ts'
import { IS_LOCAL, MARKET } from './config.ts'

export const server = rpcServer()
export const market = new MarketContract(server, MARKET)

export interface Live<T> {
  data?: T
  /** The last read failed. What was read before that is still in `data`. */
  failed: boolean
}

/** Reads something again and again while the page is being looked at. */
export function useLive<T>(read: () => Promise<T>, everyMs: (data?: T) => number, key: unknown = ''): Live<T> {
  const [state, setState] = useState<Live<T>>({ failed: false })
  const latest = useRef({ read, everyMs })
  latest.current = { read, everyMs }
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    let data: T | undefined
    setState({ failed: false })
    const tick = async () => {
      if (!document.hidden) {
        try {
          data = await latest.current.read()
          if (!stopped) setState({ data, failed: false })
        } catch (e) {
          console.warn(e)
          if (!stopped) setState({ data, failed: true })
        }
      }
      if (!stopped) timer = setTimeout(tick, latest.current.everyMs(data))
    }
    void tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [key])
  return state
}

/** Something is about to change: hosts are bidding, or a result is due. */
export const isLive = (a: Auction, now = Date.now() / 1000) => (a.state === 'open' && now < a.closesAt + 120) || a.state === 'awarded' || a.state === 'accepted'

export const useAuctions = () => useLive(() => market.recent(20), (list) => (list?.some((a) => isLive(a)) ? 2500 : 6000))

export const useAuction = (id: number | undefined) =>
  useLive(async () => (id === undefined ? undefined : market.auction(id)), (a) => (a && isLive(a) ? 1500 : 15_000), id)

export const useHosts = () => useLive<MarketHost[]>(() => market.hosts(), () => 20_000)

/** Something that happened in an auction, and the transaction that did it. */
export interface Step {
  what: string
  hostId?: number
  /** Unix seconds. */
  at: number
  tx: string
}

/** An auction is over within this many ledgers, a job of an hour included. */
const AUCTION_LEDGERS = 1500
const LEDGER_SECONDS = IS_LOCAL ? 1 : 5

/** The transactions of an auction. The RPC keeps them for about a week, so there may be none. */
export async function auctionSteps(a: Auction): Promise<Step[]> {
  const { latestLedger, oldestLedger } = await server.getHealth()
  // When a ledger closed is only roughly known from here, so start a little early.
  const age = Date.now() / 1000 - a.openedAt
  const startLedger = Math.max(oldestLedger + 1, latestLedger - Math.ceil((age / LEDGER_SECONDS) * 1.1) - 20)
  const endLedger = Math.min(latestLedger + 1, startLedger + AUCTION_LEDGERS + Math.ceil((age / LEDGER_SECONDS) * 0.2))
  if (endLedger <= startLedger) return []
  const topics = [['*', nativeToScVal(a.id, { type: 'u32' }).toXDR('base64')]]
  const { events } = await server.getEvents({ startLedger, endLedger, filters: [{ type: 'contract', contractIds: [MARKET], topics }], limit: 100 })
  return events
    .map((e) => {
      const data = scValToNative(e.value) as Record<string, unknown> | null
      const hostId = data?.host_id ?? data?.winner
      return { what: String(scValToNative(e.topic[0])), hostId: hostId === undefined ? undefined : Number(hostId), at: Date.parse(e.ledgerClosedAt) / 1000, tx: e.txHash }
    })
    .filter((s) => !s.what.startsWith('host_')) // those count hosts, not auctions
}
