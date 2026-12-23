import { useEffect, useRef, useState } from 'react'
import { MarketContract, rpcServer, type Auction, type MarketHost } from '../../../packages/core/src/index.ts'
import { MARKET } from './config.ts'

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
        } catch {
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
