const env = import.meta.env as Record<string, string | undefined>

/** The product's name, wherever the site says it. Short for Novilune, the new moon. */
export const NAME = 'Novi'

/** The public demo on testnet, as the Go live workflow left it: its contract, and its operator's server. */
const LIVE = { market: 'CDHTH7FDWKLJQIODW2EOLFYW63YCXGJQSG3VTHFCFNCMNLNNUYQUG46P', operator: 'https://marketoperator-production.up.railway.app' }

/** The market contract. Everything the site shows comes from it. */
export const MARKET = env.VITE_MARKET_CONTRACT ?? LIVE.market

/**
 * The operator's server, for paying over x402. Without one the site sends its own transactions.
 * Its address also has to be in connect-src in vercel.json, or browsers will not call it.
 */
export const OPERATOR_URL = (env.VITE_MARKET_OPERATOR_URL ?? (MARKET === LIVE.market ? LIVE.operator : '')).replace(/\/$/, '')

export const REPO = 'https://github.com/valeriusxix/Novi'

/** A network on this machine (`npm run local -- --site`): quicker ledgers, and no explorer. */
export const IS_LOCAL = /^http:/.test(env.VITE_MARKET_RPC_URL ?? '')
