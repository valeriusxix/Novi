import { useEffect, useRef, useState } from 'react'
import { nativeToScVal, scValToNative } from '@stellar/stellar-sdk'
import { isOver, MarketContract, rpcServer, type Job, type MarketConfig, type MarketHost } from '@market/core'
import { IS_LOCAL, MARKET } from './config.ts'

export const server = rpcServer()
export const market = new MarketContract(server, MARKET)

export interface Live<T> {
  data?: T
  /** The last read failed. What was read before that is still in `data`. */
  failed: boolean
  /** Read it again now. */
  again: () => void
}

/** Reads something again and again while the page is being looked at. */
export function useLive<T>(read: () => Promise<T>, everyMs: (data?: T) => number, key: unknown = ''): Live<T> {
  const [state, setState] = useState<{ data?: T; failed: boolean }>({ failed: false })
  const latest = useRef({ read, everyMs })
  latest.current = { read, everyMs }
  const wake = useRef(() => {})
  useEffect(() => {
    let run = 0
    let timer: ReturnType<typeof setTimeout>
    let data: T | undefined
    setState({ failed: false })
    const tick = async (mine: number) => {
      if (!document.hidden || data === undefined) {
        try {
          data = await latest.current.read()
          if (mine === run) setState({ data, failed: false })
        } catch (e) {
          console.warn(e)
          if (mine === run) setState({ data, failed: true })
        }
      }
      if (mine === run) timer = setTimeout(tick, latest.current.everyMs(data), mine)
    }
    wake.current = () => {
      clearTimeout(timer)
      void tick(++run)
    }
    wake.current()
    return () => {
      run = -1
      clearTimeout(timer)
    }
  }, [key])
  return { ...state, again: () => wake.current() }
}

/** Something is about to change, so it is worth looking often. */
export function isLive(j: Job, now = Date.now() / 1000): boolean {
  if (isOver(j.state)) return false
  if (j.state === 'open') return j.terms.closesAt - now < 900
  return j.state === 'rematch' || (j.dueAt ?? 0) - now < 900
}

const pace = (j: Job) => (isLive(j) ? 2000 : 15_000)

export const useJobs = () => useLive(() => market.recent(20), (list) => (list?.some((j) => isLive(j)) ? 3000 : 10_000))
export const useJob = (id: number) => useLive(() => market.job(id), (j) => (j ? pace(j) : 4000), id)
export const useHosts = () => useLive<MarketHost[]>(() => market.hosts(), () => 20_000)
export const useConfig = () => useLive<MarketConfig>(() => market.config(), () => 3_600_000)

/** Something that happened to a job, and the transaction that did it. */
export interface Step {
  what: string
  hostId?: number
  data: Record<string, unknown>
  /** Unix seconds. */
  at: number
  tx: string
}

const LEDGER_SECONDS = IS_LOCAL ? 1 : 5
/** The RPC looks through this many ledgers at a time. */
const SPAN = 10_000

/** The transactions of a job. The RPC keeps them for about a week, so there may be none. */
export async function jobSteps(j: Job): Promise<Step[]> {
  const { latestLedger, oldestLedger } = await server.getHealth()
  // When a ledger closed is only roughly known from here, so start a little early.
  const age = Date.now() / 1000 - j.openedAt
  const first = Math.max(oldestLedger + 1, latestLedger - Math.ceil((age / LEDGER_SECONDS) * 1.1) - 20)
  const topics = [['*', nativeToScVal(j.id, { type: 'u32' }).toXdr('base64')]]
  const spans = Array.from({ length: Math.min(12, Math.ceil((latestLedger + 1 - first) / SPAN)) }, (_, i) => first + i * SPAN)
  const pages = await Promise.all(
    spans.map((startLedger) => server.getEvents({ startLedger, endLedger: Math.min(latestLedger + 1, startLedger + SPAN), filters: [{ type: 'contract', contractIds: [MARKET], topics }], limit: 100 })),
  )
  return pages
    .flatMap((p) => p.events)
    .map((e) => {
      const data = (scValToNative(e.value) ?? {}) as Record<string, unknown>
      return { what: String(scValToNative(e.topic[0])), hostId: data.host_id === undefined ? undefined : Number(data.host_id), data, at: Date.parse(e.ledgerClosedAt) / 1000, tx: e.txHash }
    })
    .filter((s) => !s.what.startsWith('host_') || s.what === 'host_let_down') // the others count hosts, not jobs
}
