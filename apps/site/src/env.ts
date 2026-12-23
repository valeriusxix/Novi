// The Stellar SDK and packages/core were written for Node. This gives them what they
// look for there, before anything else loads: Buffer, and their settings.
import { Buffer } from 'buffer'

const g = globalThis as unknown as { Buffer?: typeof Buffer; process?: { env: Record<string, string | undefined> } }
g.Buffer ??= Buffer
const { VITE_MARKET_RPC_URL, VITE_MARKET_FRIENDBOT_URL, VITE_MARKET_BEACON } = import.meta.env as Record<string, string | undefined>
g.process ??= { env: { MARKET_RPC_URL: VITE_MARKET_RPC_URL, MARKET_FRIENDBOT_URL: VITE_MARKET_FRIENDBOT_URL, MARKET_BEACON: VITE_MARKET_BEACON, MARKET_HORIZON_URL: VITE_MARKET_RPC_URL } }
