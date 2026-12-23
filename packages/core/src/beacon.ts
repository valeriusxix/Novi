import { bls12_381 as bls } from '@noble/curves/bls12-381.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { envOr } from './network.ts'

/**
 * The public random beacon that opens sealed prices.
 *
 * drand's "quicknet" publishes a signature every 3 seconds, made together by
 * independent organisations, so no single one can make it early. A price sealed
 * for a round can be opened with that round's signature and with nothing else.
 * Signatures are BLS12-381, on G1, over the hash of the round's number
 * (drand's scheme bls-unchained-g1-rfc9380).
 */
export interface BeaconInfo {
  /** Where rounds are published. The first that answers is used. */
  urls: string[]
  /** hex, a compressed G2 point */
  publicKey: string
  /** When round 1 came out (unix seconds), and seconds between rounds. */
  genesis: number
  period: number
}

const QUICKNET_HASH = '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971'

export const QUICKNET: BeaconInfo = {
  urls: ['https://api.drand.sh', 'https://api2.drand.sh', 'https://api3.drand.sh', 'https://drand.cloudflare.com'].map((u) => `${u}/${QUICKNET_HASH}`),
  publicKey:
    '83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a',
  genesis: 1_692_803_367,
  period: 3,
}

/** The beacon the market opens prices with: drand, or a stand-in on this machine (`MARKET_BEACON`, a BeaconInfo as JSON). */
export const BEACON: BeaconInfo = envOr('MARKET_BEACON', '') ? (JSON.parse(envOr('MARKET_BEACON', '')) as BeaconInfo) : QUICKNET

const DST = 'BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_'

/** The G1 point that a round's signature is a multiple of. */
export function roundPoint(round: bigint) {
  const n = new Uint8Array(8)
  new DataView(n.buffer).setBigUint64(0, round)
  return bls.G1.hashToCurve(sha256(n), { DST })
}

/** When a round comes out, in unix seconds. */
export const roundTime = (b: Pick<BeaconInfo, 'genesis' | 'period'>, round: bigint) => b.genesis + (Number(round) - 1) * b.period

/** The first round that comes out at `time` or later. The market contract works it out the same way. */
export const roundAt = (b: Pick<BeaconInfo, 'genesis' | 'period'>, time: number) => BigInt(Math.max(0, Math.ceil((time - b.genesis) / b.period)) + 1)

/** Whether `signature` (hex) is the beacon's for this round. */
export function checkRound(b: Pick<BeaconInfo, 'publicKey'>, round: bigint, signature: string): boolean {
  try {
    const sig = bls.G1.Point.fromHex(signature)
    sig.assertValidity()
    const [ours, theirs] = [bls.pairing(sig, bls.G2.Point.BASE), bls.pairing(roundPoint(round), bls.G2.Point.fromHex(b.publicKey))]
    return bls.fields.Fp12.eql(ours, theirs)
  } catch {
    return false
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Fetches rounds as they come out, and checks each before it is used. */
export class Beacon {
  private known = new Map<bigint, string>()

  constructor(
    readonly info: BeaconInfo = BEACON,
    /** Not `fetch` itself: a browser refuses to run that as a method of something else. */
    private fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  /** Wait for a round's signature (hex). Throws if nobody has a good one within `patienceMs` of its time. */
  async signature(round: bigint, patienceMs = 60_000): Promise<string> {
    const known = this.known.get(round)
    if (known) return known
    const due = roundTime(this.info, round) * 1000
    const giveUpAt = Math.max(Date.now(), due) + patienceMs
    await pause(Math.max(0, due - Date.now()))
    let why = 'no answer'
    for (;;) {
      for (const url of this.info.urls) {
        try {
          const res = await this.fetchImpl(`${url}/public/${round}`, { signal: AbortSignal.timeout(5000) })
          if (!res.ok) throw new Error(`status ${res.status}`)
          const { signature } = (await res.json()) as { signature?: unknown }
          if (typeof signature !== 'string' || !checkRound(this.info, round, signature)) throw new Error('its signature does not check out')
          if (this.known.size >= 100) this.known.delete(this.known.keys().next().value!)
          this.known.set(round, signature)
          return signature
        } catch (e) {
          why = `${new URL(url).host}: ${e instanceof Error ? e.message : e}`
        }
      }
      if (Date.now() > giveUpAt) throw new Error(`the beacon's round ${round} could not be fetched (${why})`)
      await pause(500)
    }
  }
}

/**
 * A beacon with one key, for tests and for a network on your own machine.
 * Whoever holds the key can open every price early, so it is for nothing else.
 */
export class LocalBeacon {
  private secret = bls.G2.Point.Fn.fromBytes(bls.utils.randomSecretKey())
  readonly publicKey = bls.G2.Point.BASE.multiply(this.secret).toHex()

  constructor(
    readonly genesis: number,
    readonly period: number,
  ) {}

  info(urls: string[] = []): BeaconInfo {
    return { urls, publicKey: this.publicKey, genesis: this.genesis, period: this.period }
  }

  /** A round's signature, or undefined before its time. */
  signature(round: bigint, now = Date.now()): string | undefined {
    return now >= roundTime(this, round) * 1000 ? roundPoint(round).multiply(this.secret).toHex() : undefined
  }
}
