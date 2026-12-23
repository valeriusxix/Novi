import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Keypair } from '@stellar/stellar-sdk'
import { envOr, txLink } from '../../packages/core/src/index.ts'

/**
 * What the scripts remember: generated keys, deployed contracts and tx hashes.
 * Lives in .market/testnet.json (or local.json, for the network that
 * `npm run local` starts), which is git-ignored because it holds secret keys.
 */
const DIR = new URL('../../.market/', import.meta.url)
const NAME = envOr('MARKET_STATE', 'testnet')
const FILE = new URL(`${NAME}.json`, DIR)

export type Role = 'admin' | 'relay' | 'renter' | 'session'

export interface DemoHost {
  hardware: string
  /** XLM a second, for each kind of work (apps/host/src/prices.ts). */
  price: string
  key: string
  owner: string
  id?: number
}

export interface State {
  keys: Partial<Record<Role, string>>
  hosts: DemoHost[]
  market?: { id: string; /** Hash of the code it runs. */ wasm: string }
  txs: { label: string; hash: string; at: string }[]
}

export function load(): State {
  if (!existsSync(FILE)) return { keys: {}, hosts: [], txs: [] }
  try {
    return JSON.parse(readFileSync(FILE, 'utf8'))
  } catch (e) {
    // Never start over by itself: that would throw away the keys to everything on testnet so far.
    throw new Error(`${fileURLToPath(FILE)} cannot be read (${e instanceof Error ? e.message : e}). Repair it, or move it away to start with new keys.`)
  }
}

/** Only you can read the file, and it is replaced in one step, so a run that is cut off cannot leave half of it. */
export function save(s: State): void {
  mkdirSync(DIR, { recursive: true })
  chmodSync(DIR, 0o700)
  const tmp = new URL(`${NAME}.json.tmp`, DIR)
  rmSync(tmp, { force: true }) // a file that is already there would keep its permissions
  writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600, flush: true })
  renameSync(tmp, FILE)
}

export function key(s: State, role: Role): Keypair {
  if (!s.keys[role]) {
    s.keys[role] = Keypair.random().secret()
    save(s)
  }
  return Keypair.fromSecret(s.keys[role]!)
}

export function logTx(s: State, label: string, hash: string): void {
  s.txs.push({ label, hash, at: new Date().toISOString() })
  save(s)
  console.log(`  ✓ ${label}\n    ${txLink(hash)}`)
}

/** The settings of apps/relay/src/serve.ts for the market that is set up: its relay, and all demo hosts. */
export function serverSettings({ market, keys, hosts }: State): Record<'MARKET_RELAY_SECRET' | 'MARKET_CONTRACT' | 'MARKET_HOSTS', string> {
  if (!keys.relay || !market || !hosts.length || hosts.some((h) => h.id === undefined)) throw new Error('No market is set up. Run `npm run testnet:setup` first.')
  return { MARKET_RELAY_SECRET: keys.relay, MARKET_CONTRACT: market.id, MARKET_HOSTS: JSON.stringify(hosts.map((h) => ({ secret: h.key, price: h.price }))) }
}
