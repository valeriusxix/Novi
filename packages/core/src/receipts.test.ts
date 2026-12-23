import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { parseVoucher } from './protocol.ts'
import {
  auditReceipts,
  canonical,
  chargedReceipts,
  leafHash,
  merkleLevels,
  merkleRoot,
  parseReceiptList,
  receiptProblem,
  receiptsRoot,
  signReceipt,
  verifyReceipt,
  type Receipt,
} from './receipts.ts'

const channel = StrKey.encodeContract(Buffer.alloc(32, 1))
const relay = Keypair.random()

function receipt(i: number, seconds: number, price: bigint, prevCum: bigint): Receipt {
  const amount = BigInt(seconds) * price
  return {
    v: 1, channel, job: `job-${i}`, auction: i, hostId: 0, seconds,
    pricePerSec: price.toString(), amount: amount.toString(), cumulative: (prevCum + amount).toString(),
    startedAt: 1_766_000_000 + i * 100, endedAt: 1_766_000_000 + i * 100 + seconds,
    jobHash: 'aa'.repeat(32), resultHash: 'bb'.repeat(32), outcome: 'done',
  }
}

function chain(n: number) {
  const out = []
  let cum = 0n
  for (let i = 0; i < n; i++) {
    const r = receipt(i, 3 + i, 1000n, cum)
    cum = BigInt(r.cumulative)
    out.push(signReceipt(relay, r))
  }
  return out
}

describe('receipts', () => {
  it('canonical JSON sorts keys and ignores insertion order', () => {
    expect(canonical({ b: 1, a: { d: 2, c: [3, 'x'] } })).toBe('{"a":{"c":[3,"x"],"d":2},"b":1}')
  })

  it('signs and verifies, and catches tampering', () => {
    const [s] = chain(1)
    expect(verifyReceipt(s, relay.publicKey())).toBe(true)
    expect(verifyReceipt({ ...s, receipt: { ...s.receipt, amount: '1' } })).toBe(false)
    expect(verifyReceipt(s, Keypair.random().publicKey())).toBe(false)
  })

  it('merkle root is stable and order-sensitive', () => {
    const rs = chain(5).map((s) => s.receipt)
    expect(receiptsRoot(rs).equals(receiptsRoot(rs))).toBe(true)
    expect(receiptsRoot(rs).equals(receiptsRoot([...rs].reverse()))).toBe(false)
    expect(merkleRoot([]).equals(Buffer.alloc(32))).toBe(true)
  })

  it('merkle levels end in the same root, odd nodes carried up', () => {
    for (const n of [1, 2, 3, 4, 5]) {
      const leaves = Array.from({ length: n }, (_, i) => Buffer.alloc(32, i + 1))
      const levels = merkleLevels(leaves)
      expect(levels[0]).toEqual(leaves)
      expect(levels.at(-1)!.length).toBe(1)
      expect(levels.at(-1)![0].equals(merkleRoot(leaves))).toBe(true)
    }
    expect(typeof leafHash).toBe('function')
  })

  it('audit passes on a clean set and matches the anchored root', () => {
    const signed = chain(4)
    const root = receiptsRoot(signed.map((s) => s.receipt)).toString('hex')
    const res = auditReceipts(signed, { relay: relay.publicKey(), channel, expectedRoot: root })
    expect(res.problems).toEqual([])
    expect(res.count).toBe(4)
    expect(res.total).toBe(BigInt(3 + 4 + 5 + 6) * 1000n)
  })

  it('audit flags a dropped receipt, a forged one and a root mismatch', () => {
    const signed = chain(4)
    const root = receiptsRoot(signed.map((s) => s.receipt)).toString('hex')
    const missing = auditReceipts([signed[0], signed[2], signed[3]], { relay: relay.publicKey(), channel, expectedRoot: root })
    expect(missing.ok).toBe(false)
    expect(missing.problems.some((p) => p.includes('cumulative'))).toBe(true)
    expect(missing.problems.some((p) => p.includes('root'))).toBe(true)

    const forged = signReceipt(Keypair.random(), signed[1].receipt)
    const res = auditReceipts([signed[0], forged, signed[2], signed[3]], { relay: relay.publicKey(), channel })
    expect(res.problems.some((p) => p.includes('signature'))).toBe(true)
  })
})

describe('failed jobs in a list of receipts', () => {
  // done (3 s), failed, done (2 s): the failed one is charged nothing, so only the renter keeps its receipt.
  const done1 = signReceipt(relay, { ...receipt(1, 3, 1000n, 0n), outcome: 'done' })
  const failed = signReceipt(relay, { ...receipt(2, 0, 1000n, 3000n), outcome: 'failed' })
  const done2 = signReceipt(relay, { ...receipt(3, 2, 1000n, 3000n), outcome: 'done' })
  const root = receiptsRoot([done1.receipt, done2.receipt]).toString('hex')

  it('are not part of the sum or the root, whether or not the file holds them and in any order', () => {
    for (const file of [[done1, done2], [done1, failed, done2], [done2, failed, done1], [failed, done2, done1]]) {
      expect(chargedReceipts(file)).toEqual([done1, done2])
      expect(auditReceipts(file, { relay: relay.publicKey(), channel, expectedRoot: root })).toMatchObject({ ok: true, total: 5000n, count: 2, problems: [] })
    }
  })

  it('must still be signed by the relay and be for this channel', () => {
    const forged = signReceipt(Keypair.random(), failed.receipt)
    const elsewhere = signReceipt(relay, { ...failed.receipt, channel: StrKey.encodeContract(Buffer.alloc(32, 2)) })
    for (const bad of [forged, elsewhere]) expect(auditReceipts([done1, bad, done2], { relay: relay.publicKey(), channel }).ok).toBe(false)
  })

  it('from before failed jobs were free still count what they charged', () => {
    const charged = signReceipt(relay, { ...receipt(2, 1, 1000n, 3000n), outcome: 'failed' })
    expect(auditReceipts([done1, charged], { relay: relay.publicKey(), channel })).toMatchObject({ ok: true, count: 2, total: 4000n })
  })
})

describe('receipts from outside', () => {
  const [good] = chain(1)
  const tampered: [string, unknown][] = [
    ['null', null],
    ['a string', 'x'],
    ['nothing inside', {}],
    ['no signer', { ...good, signer: 'me' }],
    ['a bad signature', { ...good, sig: 'x' }],
    ['a number where an amount belongs', { ...good, receipt: { ...good.receipt, amount: 5 } }],
    ['an amount that is not a number', { ...good, receipt: { ...good.receipt, cumulative: 'lots' } }],
    ['a negative amount', { ...good, receipt: { ...good.receipt, amount: '-1' } }],
    ['no job hash', { ...good, receipt: { ...good.receipt, jobHash: undefined } }],
    ['half a second', { ...good, receipt: { ...good.receipt, seconds: 1.5 } }],
    ['an outcome nobody knows', { ...good, receipt: { ...good.receipt, outcome: 'maybe' } }],
    ['another version', { ...good, receipt: { ...good.receipt, v: 2 } }],
  ]

  it('accepts what the relay signs', () => {
    expect(receiptProblem(good)).toBeNull()
    expect(parseReceiptList([good])).toEqual([good])
    expect(() => parseReceiptList({ receipts: [] })).toThrow(/list of receipts/)
  })

  for (const [name, value] of tampered) {
    it(`reports ${name} instead of crashing`, () => {
      expect(receiptProblem(value)).toBeTruthy()
      expect(() => parseReceiptList([good, value])).toThrow(/^receipt 2: /)
      const audit = auditReceipts([good, value as typeof good], { relay: relay.publicKey(), channel })
      expect(audit.ok).toBe(false)
      expect(audit.problems[0]).toMatch(/^receipt 2: /)
    })
  }
})

describe('vouchers from outside', () => {
  const sig = Buffer.alloc(64, 1).toString('base64')

  it('reads a decimal amount and a 64-byte signature', () => {
    expect(parseVoucher({ amount: '100000', sig })).toEqual({ amount: 100_000n, sig: Buffer.alloc(64, 1) })
    expect(parseVoucher({ amount: '0', sig })?.amount).toBe(0n)
  })

  it('returns null for anything else', () => {
    for (const amount of [undefined, null, 1, 1.5, '', '1.5', '-1', '0x10', '01', '1e3', ' 1', {}, '9'.repeat(40)]) expect(parseVoucher({ amount, sig })).toBeNull()
    for (const s of [undefined, null, 5, '', 'x', Buffer.alloc(63).toString('base64'), Buffer.alloc(65).toString('base64')]) {
      expect(parseVoucher({ amount: '1', sig: s })).toBeNull()
    }
  })
})
