import { describe, expect, it } from 'vitest'
import { Beacon, checkRound, LocalBeacon, QUICKNET, roundAt, roundTime } from './beacon.ts'
import { bidCommitment, BOX_BYTES, checkEvidence, isSignedProperly, openBid, sealBid, sealKeyFrom, type BidContext } from './seal.ts'

const beacon = new LocalBeacon(1_700_000_000, 3)
const relay = sealKeyFrom(new Uint8Array(32).fill(1))
const to = { relay: relay.publicKey, beacon }
const ctx: BidContext = { tag: new Uint8Array(32).fill(7).fill(0, 0, 1), hostId: 4, round: 1000n }
const signature = beacon.signature(ctx.round)!
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const changed = (b: Uint8Array, at: number) => {
  const out = b.slice()
  out[at] ^= 1
  return out
}

describe('the beacon', () => {
  // drand's real round 1000, as published.
  const real = 'b44679b9a59af2ec876b1a6b1ad52ea9b1615fc3982b19576350f93447cb1125e342b73a8dd2bacbe47e4b6b63ed5e39'

  it("takes drand's own signature for the right round only", () => {
    expect(checkRound(QUICKNET, 1000n, real)).toBe(true)
    expect(checkRound(QUICKNET, 1001n, real)).toBe(false)
    expect(checkRound(beacon, 1000n, real)).toBe(false)
    expect(checkRound(QUICKNET, 1000n, 'zz')).toBe(false)
  })

  it('knows when rounds come out', () => {
    expect(roundTime(QUICKNET, 1n)).toBe(QUICKNET.genesis)
    for (const t of [0, 1, 2, 3, 4, 1000]) {
      const round = roundAt(QUICKNET, QUICKNET.genesis + t)
      expect(roundTime(QUICKNET, round)).toBeGreaterThanOrEqual(QUICKNET.genesis + t)
      expect(roundTime(QUICKNET, round - 1n)).toBeLessThan(QUICKNET.genesis + t)
    }
    const future = roundAt(beacon, Date.now() / 1000 + 60)
    expect(beacon.signature(future)).toBeUndefined()
  })

  it('tries other servers until one gives a good signature', async () => {
    const asked: string[] = []
    const answers: Record<string, () => Response> = {
      'a.test': () => new Response('down', { status: 500 }),
      'b.test': () => Response.json({ signature: real }), // a real one, but not for this round
      'c.test': () => Response.json({ signature }),
    }
    const b = new Beacon(beacon.info(Object.keys(answers).map((h) => `https://${h}`)), (async (url: string) => {
      asked.push(url)
      return answers[new URL(url).host]()
    }) as typeof fetch)
    expect(await b.signature(1000n)).toBe(signature)
    expect(await b.signature(1000n)).toBe(signature)
    expect(asked).toEqual(['a', 'b', 'c'].map((h) => `https://${h}.test/public/1000`))
  })
})

describe('sealed prices', () => {
  it('open for the relay once the round is out', () => {
    const bid = sealBid(123_456n, ctx, to)
    expect(bid.box.length).toBe(BOX_BYTES)
    const res = openBid(bid, ctx, relay, signature)
    if (!('opened' in res)) throw new Error('did not open')
    expect(res.opened.price).toBe(123_456n)
    expect(hex(bidCommitment(ctx, res.opened))).toBe(hex(bid.commitment))
    // The same price looks different every time.
    expect(hex(sealBid(123_456n, ctx, to).commitment)).not.toBe(hex(bid.commitment))
    expect(() => sealBid(1n << 64n, ctx, to)).toThrow()
  })

  it('stay shut without either key', () => {
    const bid = sealBid(5n, ctx, to)
    // The relay before the round is out: all it has is earlier signatures.
    expect(openBid(bid, ctx, relay, beacon.signature(999n)!)).toHaveProperty('evidence')
    // Everyone else after it is out.
    expect(openBid(bid, ctx, sealKeyFrom(new Uint8Array(32).fill(2)), signature)).toHaveProperty('evidence')
  })

  it('are good for one host in one auction', () => {
    const bid = sealBid(5n, ctx, to)
    for (const other of [{ ...ctx, hostId: 5 }, { ...ctx, tag: changed(ctx.tag, 9) }, { ...ctx, round: 1001n }]) {
      expect(isSignedProperly(bid, other)).toBe(false)
    }
    for (const at of [0, 100, 130, 182, 190, 240]) expect(isSignedProperly({ ...bid, box: changed(bid.box, at) }, ctx)).toBe(false)
    expect(isSignedProperly({ ...bid, commitment: changed(bid.commitment, 31) }, ctx)).toBe(false)
  })
})

describe('evidence that a bid cannot be opened', () => {
  /** Properly signed by whoever made it, but locked with some other beacon's key, so this one's signature does not open it. */
  const badBid = () => sealBid(5n, ctx, { relay: relay.publicKey, beacon: new LocalBeacon(1, 3) })

  it('convinces everyone', () => {
    const bid = badBid()
    expect(isSignedProperly(bid, ctx)).toBe(true)
    const res = openBid(bid, ctx, relay, signature)
    if (!('evidence' in res)) throw new Error('opened')
    expect(checkEvidence(bid, ctx, relay.publicKey, signature, res.evidence)).toBe(true)
    // Only with the secret that belongs to that box.
    expect(checkEvidence(bid, ctx, relay.publicKey, signature, { ...res.evidence, proof: changed(res.evidence.proof, 40) })).toBe(false)
    expect(checkEvidence(bid, ctx, relay.publicKey, signature, { shared: relay.publicKey, proof: res.evidence.proof })).toBe(false)
    expect(checkEvidence(bid, ctx, relay.publicKey, signature, { shared: new Uint8Array(32), proof: new Uint8Array(64) })).toBe(false)
  })

  it('cannot be made for a good bid', () => {
    const good = sealBid(5n, ctx, to)
    // The honest secret opens it, so it proves the opposite.
    const res = openBid(good, ctx, relay, beacon.signature(999n)!)
    if (!('evidence' in res)) throw new Error('opened')
    expect(checkEvidence(good, ctx, relay.publicKey, signature, res.evidence)).toBe(false)
  })

  it('gives nothing away about a bid that somebody else copied from', () => {
    const victim = sealBid(5n, ctx, to)
    const thief = { ...ctx, hostId: 9 }
    // Host 9 sends host 4's box as its own, hoping the relay publishes the secret it shares with it.
    const res = openBid(victim, thief, relay, signature)
    if (!('evidence' in res)) throw new Error('opened')
    expect(res.evidence.shared.every((b) => b === 0)).toBe(true)
    expect(checkEvidence(victim, thief, relay.publicKey, signature, res.evidence)).toBe(true)
  })
})
