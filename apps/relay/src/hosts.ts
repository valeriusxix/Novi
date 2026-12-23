import type { Keypair } from '@stellar/stellar-sdk'
import { AUTH_HEADER, signRequest } from '../../../packages/core/src/index.ts'
import type { HostInfo, RelayChain } from './chain.ts'
import { checkHostUrl, type HostFetch, type PrivateHosts } from './hostFetch.ts'
import { errText, RelayError, withTimeout } from './util.ts'

/** If the market cannot be read, go on with a list at most this old. */
const LIST_MAX_STALE_MS = 5 * 60_000

/** The host answered with an error, or (with no `status`) did not answer. */
export class HostCallError extends RelayError {
  constructor(
    message: string,
    readonly hostStatus?: number,
  ) {
    super(502, message)
  }
}

/** The hosts in the market, where each can be reached, and signed calls to them. */
export class Hosts {
  private urls = new Map<string, { url: string; at: number }>() // host key -> where it last said it is
  private list?: { at: number; hosts: HostInfo[] }
  private loading?: Promise<HostInfo[]>

  constructor(
    private opts: {
      key: Keypair
      chain: Pick<RelayChain, 'activeHosts'>
      fetch: HostFetch
      allowPrivate: PrivateHosts
      log: (msg: string) => void
      cacheMs: number
      announceRefreshMs: number
      staleMs: number
      chainTimeoutMs: number
      hostTimeoutMs: number
    },
  ) {}

  private load(force = false): Promise<HostInfo[]> {
    const { list } = this
    if (!force && list && Date.now() - list.at <= this.opts.cacheMs) return Promise.resolve(list.hosts)
    this.loading ??= withTimeout(this.opts.chain.activeHosts(), this.opts.chainTimeoutMs, 'reading the host list')
      .then(
        (hosts) => {
          this.list = { at: Date.now(), hosts }
          return hosts
        },
        (e) => {
          this.opts.log(`could not read the host list: ${errText(e)}`)
          if (list && Date.now() - list.at <= LIST_MAX_STALE_MS) return list.hosts
          throw new RelayError(503, 'the host list cannot be read right now, try again shortly')
        },
      )
      .finally(() => {
        this.loading = undefined
      })
    return this.loading
  }

  /**
   * The listed host with this key. The list is re-read for an unknown key
   * at most every `announceRefreshMs`, so random keys cannot flood the RPC.
   */
  async listed(hostKey: string): Promise<HostInfo> {
    let host = this.list?.hosts.find((h) => h.hostKey === hostKey)
    if (!host && !(this.list && Date.now() - this.list.at < this.opts.announceRefreshMs)) {
      host = (await this.load(true)).find((h) => h.hostKey === hostKey)
    }
    if (!host) throw new RelayError(403, 'host key is not listed in the market')
    return host
  }

  /**
   * A host tells the relay where to reach it. Only listed hosts are accepted.
   * They repeat this every minute: one that goes quiet gets no new jobs.
   */
  async announce(hostKey: string, url: string): Promise<HostInfo> {
    let checked: string
    try {
      checked = checkHostUrl(url, this.opts.allowPrivate)
    } catch (e) {
      throw new RelayError(400, errText(e))
    }
    const host = await this.listed(hostKey)
    if (this.where(hostKey) !== checked) this.opts.log(`host ${host.id} (${host.hardware}) announced at ${checked}`)
    this.urls.set(hostKey, { url: checked, at: Date.now() })
    return host
  }

  /** Where a host is, if it has said so lately. */
  where(hostKey: string): string | undefined {
    const known = this.urls.get(hostKey)
    return known && Date.now() - known.at < this.opts.staleMs ? known.url : undefined
  }

  /** Hosts that have announced themselves lately. */
  get online(): number {
    return [...this.urls.keys()].filter((k) => this.where(k)).length
  }

  async byId(id: number): Promise<HostInfo | undefined> {
    const find = (list: HostInfo[]) => list.find((h) => h.id === id)
    return find(await this.load()) ?? find(await this.load(true))
  }

  /**
   * Let every host that is online know of an auction. Whether they bid is up to
   * them: they read the terms on chain, and answer there.
   */
  async tell(auction: number): Promise<void> {
    const online = (await this.load()).flatMap((host) => {
      const url = this.where(host.hostKey)
      return url ? [{ host, url }] : []
    })
    await Promise.allSettled(online.map(({ host, url }) => this.call(host, url, 'POST', '/auctions', { auction })))
  }

  /** Send a host no more jobs until it announces itself again. */
  drop(hostKey: string): void {
    this.urls.delete(hostKey)
  }

  /** A request to a host, signed by the relay for that host only. */
  async call(host: HostInfo, url: string, method: 'GET' | 'POST', path: string, data?: unknown): Promise<Record<string, unknown>> {
    const body = data === undefined ? '' : JSON.stringify(data)
    let ok: boolean
    let status: number
    let text: string
    try {
      const res = await this.opts.fetch(`${url}${path}`, {
        method,
        headers: { 'content-type': 'application/json', [AUTH_HEADER]: signRequest(this.opts.key, host.hostKey, method, path, body) },
        body: method === 'GET' ? undefined : body,
        signal: AbortSignal.timeout(this.opts.hostTimeoutMs),
      })
      ;({ ok, status } = res)
      text = await res.text()
    } catch (e) {
      this.opts.log(`host ${host.id} did not answer ${method} ${path}: ${errText(e)}`)
      throw new HostCallError('the host cannot be reached')
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    if (!json || typeof json !== 'object') throw new HostCallError(`the host sent a bad answer (${status})`, status)
    const out = json as Record<string, unknown>
    if (!ok) throw new HostCallError(`the host answered: ${hostText(out.error, `status ${status}`)}`, status)
    return out
  }
}

/** Text a host wrote, cut to a length fit for passing on. */
export function hostText(value: unknown, fallback: string): string {
  return typeof value === 'string' && value ? value.slice(0, 300) : fallback
}
