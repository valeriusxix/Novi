const env = import.meta.env as Record<string, string | undefined>

/** The product's name, wherever the site says it. A working name for now. */
export const NAME = 'Compute market'

/** The market contract. Everything the site shows comes from it. By default the one of the run in docs/testnet.md. */
export const MARKET = env.VITE_MARKET_CONTRACT ?? 'CBNEWGLQTZCQAD5GXTRXPHGXZQPRR3TKUVS7GM7YS5WIZ5DMVHLGQHTX'

/**
 * The operator's server, for paying over x402. Without one the site sends its own transactions.
 * Its address also has to be in connect-src in vercel.json, or browsers will not call it.
 */
export const OPERATOR_URL = (env.VITE_MARKET_OPERATOR_URL ?? '').replace(/\/$/, '')

export const REPO = 'https://github.com/valeriusxix/cella-market'

/** A network on this machine (`npm run local -- --site`): quicker ledgers, and no explorer. */
export const IS_LOCAL = /^http:/.test(env.VITE_MARKET_RPC_URL ?? '')
