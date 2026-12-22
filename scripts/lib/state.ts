import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Keypair } from '@stellar/stellar-sdk'

/**
 * Local testnet state: generated keys, deployed contract ids and tx hashes.
 * Lives in .market/testnet.json, which is git-ignored because it holds testnet
 * secret keys. Public ids and hashes are also written to docs/testnet.md.
 */
const DIR = new URL('../../.market/', import.meta.url)
const FILE = new URL('testnet.json', DIR)

export type Role = 'admin' | 'relay' | 'renter' | 'hostOwner' | 'session'

export interface State {
  keys: Partial<Record<Role, string>>
  contracts: { registry?: string; channel?: string; privateChannel?: string; e2eChannel?: string }
  hostId?: number
  wasm: { registry?: string; channel?: string }
  /** Wasm hash each deployed contract was built from. */
  deployedWasm?: { registry?: string }
  txs: { label: string; hash: string; at: string }[]
  hostKeys?: Record<string, string>
}

export function load(): State {
  if (!existsSync(FILE)) return { keys: {}, contracts: {}, wasm: {}, txs: [] }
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
  const tmp = new URL('testnet.json.tmp', DIR)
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
  console.log(`  ✓ ${label}\n    https://stellar.expert/explorer/testnet/tx/${hash}`)
}
