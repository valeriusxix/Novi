import { Asset, Config, Networks } from '@stellar/stellar-sdk'

// The site runs this code in the browser, where apps/site/src/env.ts puts its settings in the same place.
// Written like this because its build replaces the words "process.env" with an empty object.
const { process: host } = globalThis as { process?: { env?: Record<string, string | undefined> } }
const env = host?.env ?? {}

/** An environment variable, or `fallback` when it is unset or empty (MCP configs often hold ""). */
export function envOr(name: string, fallback: string): string {
  const v = env[name]?.trim()
  return v ? v : fallback
}

/** An environment variable that must be set. */
export function requireEnv(name: string): string {
  const v = env[name]?.trim()
  if (!v) throw new Error(`Missing ${name}`)
  return v
}

/**
 * A whole number from the environment, or `fallback` when it is unset or
 * empty. Anything else is an error: a typo must not become NaN, because every
 * comparison with NaN is false and the limit it was meant to set is gone.
 */
export function envInt(name: string, fallback: number, range: { min?: number; max?: number } = {}): number {
  const { min = 0, max = Number.MAX_SAFE_INTEGER } = range
  const v = env[name]?.trim()
  if (!v) return fallback
  const n = Number(v)
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${v}"`)
  }
  return n
}

/** A yes/no setting from the environment: 1, true, yes, on or 0, false, no, off. */
export function envFlag(name: string, fallback: boolean): boolean {
  const v = env[name]?.trim().toLowerCase()
  if (!v) return fallback
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  throw new Error(`${name} must be true or false, got "${v}"`)
}

/** Whether an address is on this machine, where nobody is in between. */
const isLoopback = (url: URL) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)

/**
 * An address of a server we rely on. Without encryption, whoever is in between
 * could answer in its place, so plain http is only for this machine.
 */
export function serverUrl(address: string): string {
  const url = new URL(address)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) throw new Error(`${address} has to start with https:// (http:// is only for this machine)`)
  return address.replace(/\/+$/, '')
}

/** Stellar testnet, the only network this build runs on, or a stand-in for it on this machine (tools/localnet). */
export const TESTNET = {
  id: 'testnet' as const,
  passphrase: Networks.TESTNET,
  rpcUrl: serverUrl(envOr('MARKET_RPC_URL', 'https://soroban-testnet.stellar.org')),
  friendbotUrl: serverUrl(envOr('MARKET_FRIENDBOT_URL', 'https://friendbot.stellar.org')),
  /** Asked how long ledgers take, by the x402 library, and what the operator's accounts spent today, by the operator. */
  horizonUrl: serverUrl(envOr('MARKET_HORIZON_URL', 'https://horizon-testnet.stellar.org')),
  explorer: 'https://stellar.expert/explorer/testnet',
}

/** Stellar Asset Contract address for native XLM on testnet. */
export const XLM_SAC_TESTNET = Asset.native().contractId(Networks.TESTNET)

/** 1 XLM = 10,000,000 stroops. */
export const STROOPS_PER_XLM = 10_000_000n

/**
 * XLM to stroops, exactly. An amount finer than one stroop (more than 7
 * decimals, unless the extra ones are zeros) is refused instead of being cut
 * short, so nobody signs for a different amount than the one they wrote.
 */
export function xlmToStroops(xlm: string | number): bigint {
  const m = String(xlm).trim().match(/^(\d+)(?:\.(\d{1,7})0*)?$/)
  if (!m) throw new Error(`Bad XLM amount: ${xlm} (use digits, with at most 7 decimals)`)
  return BigInt(m[1]) * STROOPS_PER_XLM + BigInt((m[2] ?? '').padEnd(7, '0'))
}

export function stroopsToXlm(stroops: bigint): string {
  const neg = stroops < 0n
  const v = neg ? -stroops : stroops
  const whole = v / STROOPS_PER_XLM
  const frac = (v % STROOPS_PER_XLM).toString().padStart(7, '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''}`
}

/** Explorers know nothing of a network on this machine. */
const isLocal = isLoopback(new URL(TESTNET.rpcUrl))
// Libraries that make their own connections go by this. It stays off for every other address.
if (isLocal) Config.setAllowHttp(true)

export function txLink(hash: string): string {
  return isLocal ? `local transaction ${hash}` : `${TESTNET.explorer}/tx/${hash}`
}

export function contractLink(id: string): string {
  return isLocal ? 'on the local network' : `${TESTNET.explorer}/contract/${id}`
}
