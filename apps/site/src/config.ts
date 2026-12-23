const env = import.meta.env as Record<string, string | undefined>

/** The product's name, wherever the site says it. A working name for now. */
export const NAME = 'Compute market'

/** The market contract. Everything the site shows comes from it. */
export const MARKET = env.VITE_MARKET_CONTRACT ?? ''

/** The relay that opens auctions. Without one the site shows the market but cannot rent. */
export const RELAY_URL = (env.VITE_MARKET_RELAY_URL ?? '').replace(/\/$/, '')

export const REPO = 'https://github.com/valeriusxix/cella-market'
