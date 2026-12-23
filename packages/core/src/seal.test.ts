import { describe, expect, it } from 'vitest'
import { Beacon, checkRound, LocalBeacon, QUICKNET, roundAt, roundTime } from './beacon.ts'
import { BOX_BYTES, checkEvidence, CLIENT, commitTo, isSignedProperly, openOffer, sealKeyFrom, sealOffer, type SealContext } from './seal.ts'

const beacon = new LocalBeacon(1_700_000_000, 3)
const operator = sealKeyFrom(new Uint8Array(32).fill(1))
const to = { operator: operator.publicKey, beacon }
const ctx: SealContext = { tag: new Uint8Array(32).fill(7).fill(0, 0, 1), who: 4, round: 1000n }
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

describe('sealed offers', () => {
  it('open for the operator once the round is out', () => {
    const bid = sealOffer({ price: 123_456n, time: 60 }, ctx, to)
    expect(bid.box.length).toBe(BOX_BYTES)
    const res = openOffer(bid, ctx, operator, signature)
    if (!('opened' in res)) throw new Error('did not open')
    expect(res.opened).toMatchObject({ price: 123_456n, time: 60 })
    expect(hex(commitTo(ctx, res.opened))).toBe(hex(bid.commitment))
    // The same price looks different every time.
    expect(hex(sealOffer({ price: 123_456n, time: 60 }, ctx, to).commitment)).not.toBe(hex(bid.commitment))
    expect(() => sealOffer({ price: 1n << 64n, time: 60 }, ctx, to)).toThrow()
    for (const time of [-1, 1.5, 2 ** 32]) expect(() => sealOffer({ price: 1n, time }, ctx, to)).toThrow()
  })

  it('stay shut without either key', () => {
    const bid = sealOffer({ price: 5n, time: 60 }, ctx, to)
    // The operator before the round is out: all it has is earlier signatures.
    expect(openOffer(bid, ctx, operator, beacon.signature(999n)!)).toHaveProperty('evidence')
    // Everyone else after it is out.
    expect(openOffer(bid, ctx, sealKeyFrom(new Uint8Array(32).fill(2)), signature)).toHaveProperty('evidence')
  })

  it('are good for one host in one auction', () => {
    const bid = sealOffer({ price: 5n, time: 60 }, ctx, to)
    for (const other of [{ ...ctx, who: 5 }, { ...ctx, tag: changed(ctx.tag, 9) }, { ...ctx, round: 1001n }]) {
      expect(isSignedProperly(bid, other)).toBe(false)
    }
    for (const at of [0, 100, 130, 186, 190, 240]) expect(isSignedProperly({ ...bid, box: changed(bid.box, at) }, ctx)).toBe(false)
    expect(isSignedProperly({ ...bid, commitment: changed(bid.commitment, 31) }, ctx)).toBe(false)
  })
})

describe("a client's budget", () => {
  it('is sealed like a bid, and its commitment stands on its own', () => {
    const budget = { ...ctx, who: CLIENT }
    const sealed = sealOffer({ price: 900n, time: 0 }, budget, to)
    const res = openOffer(sealed, budget, operator, signature)
    if (!('opened' in res)) throw new Error('did not open')
    expect(res.opened.price).toBe(900n)
    // The proof takes it without a tag. What ties it to its job is the box, which does not open for another one.
    expect(hex(commitTo({ tag: new Uint8Array(32), who: CLIENT }, res.opened))).toBe(hex(sealed.commitment))
    expect(isSignedProperly(sealed, { ...budget, tag: changed(ctx.tag, 9) })).toBe(false)
  })
})

describe('evidence that a bid cannot be opened', () => {
  /** Properly signed by whoever made it, but locked with some other beacon's key, so this one's signature does not open it. */
  const badBid = () => sealOffer({ price: 5n, time: 60 }, ctx, { operator: operator.publicKey, beacon: new LocalBeacon(1, 3) })

  it('convinces everyone', () => {
    const bid = badBid()
    expect(isSignedProperly(bid, ctx)).toBe(true)
    const res = openOffer(bid, ctx, operator, signature)
    if (!('evidence' in res)) throw new Error('opened')
    expect(checkEvidence(bid, ctx, operator.publicKey, signature, res.evidence)).toBe(true)
    // Only with the secret that belongs to that box.
    expect(checkEvidence(bid, ctx, operator.publicKey, signature, { ...res.evidence, proof: changed(res.evidence.proof, 40) })).toBe(false)
    expect(checkEvidence(bid, ctx, operator.publicKey, signature, { shared: operator.publicKey, proof: res.evidence.proof })).toBe(false)
    expect(checkEvidence(bid, ctx, operator.publicKey, signature, { shared: new Uint8Array(32), proof: new Uint8Array(64) })).toBe(false)
  })

  it('cannot be made for a good bid', () => {
    const good = sealOffer({ price: 5n, time: 60 }, ctx, to)
    // The honest secret opens it, so it proves the opposite.
    const res = openOffer(good, ctx, operator, beacon.signature(999n)!)
    if (!('evidence' in res)) throw new Error('opened')
    expect(checkEvidence(good, ctx, operator.publicKey, signature, res.evidence)).toBe(false)
  })

  it('gives nothing away about a bid that somebody else copied from', () => {
    const victim = sealOffer({ price: 5n, time: 60 }, ctx, to)
    const thief = { ...ctx, who: 9 }
    // Host 9 sends host 4's box as its own, hoping the operator publishes the secret it shares with it.
    const res = openOffer(victim, thief, operator, signature)
    if (!('evidence' in res)) throw new Error('opened')
    expect(res.evidence.shared.every((b) => b === 0)).toBe(true)
    expect(checkEvidence(victim, thief, operator.publicKey, signature, res.evidence)).toBe(true)
  })
})
