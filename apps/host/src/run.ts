import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Keypair } from '@stellar/stellar-sdk'
import { Bidder, type BidderMarket } from './bidder.ts'
import { Host } from './host.ts'
import { hostHttp } from './http.ts'

export interface HostSetup {
  key: Keypair
  market: BidderMarket
  /** The relay's public key: only requests it signs are served. */
  relayKey: string
  /** What a second of work costs this host when it has nothing else to do, in stroops. */
  price: bigint
  /** Port on 127.0.0.1. 0 picks a free one. */
  port: number
  /** Hugging Face model id for `generate` jobs. */
  model?: string
  maxJobs?: number
  log?: (msg: string) => void
}

/**
 * What a second costs a host with this many jobs on already: half as much again
 * for each, because they slow each other down.
 */
export const priceWhenBusy = (price: bigint, jobs: number): bigint => (price * BigInt(2 + jobs)) / 2n

/** Start a host: it bids in auctions, and runs the jobs it wins. */
export async function startHost(setup: HostSetup): Promise<{ host: Host; url: string; stop: () => void }> {
  const { key, market, relayKey, log = console.log } = setup
  const host = new Host({ key, model: setup.model, maxJobs: setup.maxJobs })
  if (host.model) {
    log(`loading ${host.model} for generate jobs…`)
    await host.prewarm().then(
      () => log('model ready'),
      (e) => log(`model not available, so no generate jobs: ${e instanceof Error ? e.message : e}`),
    )
  }
  const bidder: Bidder = new Bidder({
    key,
    market,
    log,
    price: (kind) => {
      const busy = host.running + bidder.expecting
      return host.kinds.includes(kind) && busy < host.maxJobs ? priceWhenBusy(setup.price, busy) : undefined
    },
  })
  const server: Server = hostHttp(host, relayKey, bidder)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(setup.port, '127.0.0.1', resolve)
  })
  const stopWatching = bidder.watch()
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    host,
    url,
    stop: () => {
      stopWatching()
      server.close()
      host.close() // or its jobs would run on without it
    },
  }
}
