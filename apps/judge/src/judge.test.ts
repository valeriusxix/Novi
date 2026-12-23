import { Keypair } from '@stellar/stellar-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { calls, JUDGE_WITHIN, sealClaim, sealComplaint, sealHandover, sealLetter, sealResult, type FullJob, type Work } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { HostClient, MarketClient } from '@market/sdk'
import { Judge, type JudgeOptions } from './judge.ts'

let market: FakeMarket
let client: MarketClient
let judge: Judge
const now = () => Math.floor(Date.now() / 1000)

const newJudge = (over: Partial<JudgeOptions> = {}) => new Judge({ market: market.contract, key: market.judge, sealKeys: [market.judgeSeal], log: () => undefined, ...over })

beforeEach(() => {
  market = new FakeMarket()
  client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
  judge = newJudge()
})

const post = async (work: Work) => client.post({ work, summary: 'Some work', budget: 100n })

/** A job whose result was rejected. */
async function dispute(work: Work, output: unknown, change: (c: { reason: string; job: FullJob; replySecret: string }) => void = () => undefined): Promise<number> {
  const { id, full } = await post(work)
  const { terms } = await market.job(id)
  market.setPaper(id, 'result', sealResult(output, market.tag(id), terms.replyKey))
  market.set(id, 'disputed', { due_at: BigInt(now() + JUDGE_WITHIN) })
  const complaint = { reason: 'It is wrong', job: structuredClone(full), replySecret: client.replyKey(terms.details).secret.toString(16) }
  change(complaint)
  market.setPaper(id, 'complaint', sealComplaint(complaint, market.tag(id), market.judgeSeal.publicKey))
  return id
}

/** The verdicts it has given, once it has given this many. */
async function verdicts(n: number, by = judge): Promise<unknown[][]> {
  await by.look()
  await vi.waitFor(() => expect(market.calls.filter((c) => c === 'judge')).toHaveLength(n), 10_000)
  return market.sent.filter((s) => s.fn === 'judge').map((s) => s.args)
}
const verdict = async (id: number) => {
  const all = await verdicts(market.calls.filter((c) => c === 'judge').length + 1)
  return all.find(([job]) => job === id)?.[1]
}

const work: Work = { kind: 'primes', n: 1000 }
const good = { n: 1000, primes: 168 }

describe('the stand-in judge', () => {
  it('does the work again, and sides with whoever is right', async () => {
    expect(await verdict(await dispute(work, { primes: 168, n: 1000 }))).toBe(true)
    expect(await verdict(await dispute(work, { n: 1000, primes: 167 }))).toBe(false)
    expect(await verdict(await dispute(work, 'here you go'))).toBe(false)
  })

  it('goes by what a result says, and not by how it is written', async () => {
    for (const right of ['168', ' 168\n', 168, '{"primes":168,"n":1000}', { primes: 168 }]) expect(await verdict(await dispute(work, right)), JSON.stringify(right)).toBe(true)
    for (const wrong of ['167', '168.5', 'about 168', '', null, { primes: '168' }, { n: 999, primes: 168 }]) expect(await verdict(await dispute(work, wrong)), JSON.stringify(wrong)).toBe(false)
    const digest = 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262'
    const chain: Work = { kind: 'hash', input: 'moon', rounds: 2 }
    expect(await verdict(await dispute(chain, digest))).toBe(false)
    const { runWork } = await import('@market/runner')
    const { digest: real } = (await runWork(chain)) as { digest: string }
    expect(await verdict(await dispute(chain, real.toUpperCase()))).toBe(true)
  })

  it('leaves the jobs of another judge alone', async () => {
    const id = await dispute(work, 'wrong')
    market.set(id, 'disputed', { judge: Keypair.random().publicKey() })
    await judge.look()
    expect(await judge.open()).toEqual({ disputes: [], claims: [] })
    expect(market.calls).toEqual(['post'])
  })

  it('does not let a client complain about something else than it asked for', async () => {
    expect(await verdict(await dispute(work, good, (c) => (c.job.work = { kind: 'primes', n: 999 })))).toBe(true)
    expect(await verdict(await dispute(work, good, (c) => (c.replySecret = '1234')))).toBe(true)
    expect(await verdict(await dispute(work, good, (c) => (c.replySecret = 'nothing')))).toBe(true)
  })

  it('sides with the client when the result was not sealed for it', async () => {
    const id = await dispute(work, 'x')
    market.setPaper(id, 'result', new Uint8Array(200))
    expect(await verdict(id)).toBe(false)
  })

  it('leaves work that cannot be checked by doing it again to a person', async () => {
    const id = await dispute({ kind: 'custom', text: 'A poem' }, 'Roses are red')
    await judge.look()
    expect(market.calls).toEqual(['post'])
    const job = await market.job(id)
    expect(await judge.read(job)).toMatchObject({ reason: 'It is wrong', full: { work: { text: 'A poem' } }, output: 'Roses are red' })
    await judge.rule(job, { payHost: false, why: 'a person decided' })
    expect(market.sent.at(-1)).toEqual({ fn: 'judge', by: market.judge.publicKey(), args: [id, false] })
  })

  it('sends its verdict once', async () => {
    const id = await dispute(work, 'wrong')
    expect(await verdicts(1)).toEqual([[id, false]])
    await judge.look()
    expect(market.sent.slice(1)).toEqual([{ fn: 'judge', by: market.judge.publicKey(), args: [id, false] }])
  })
})

describe('what must not stop it', () => {
  const malformed = ['{}', 'null', '5', '"text"', 'not json', '{"job":{}}', '{"reason":"x","replySecret":"1"}', '{"reason":"x","replySecret":5,"job":null}', '{"reason":"x","replySecret":"1","job":{"salt":"ab","work":{"kind":"primes","n":5}}}']

  it('a complaint that is not one: its client loses, and the other disputes are decided', async () => {
    const fair = await dispute(work, 'wrong')
    const ids = []
    for (const text of malformed) {
      const id = await dispute(work, good)
      market.setPaper(id, 'complaint', sealLetter(text, `complaint ${Buffer.from(market.tag(id)).toString('hex')}`, market.judgeSeal.publicKey))
      ids.push(id)
    }
    const given = await verdicts(ids.length + 1)
    expect(given).toContainEqual([fair, false])
    for (const id of ids) expect(given).toContainEqual([id, true])
  })

  it('a job that cannot be dealt with just now: it is tried again, and the others go on', async () => {
    const [stuck, other] = [await dispute(work, good), await dispute(work, 'wrong')]
    const real = market.paper.bind(market)
    market.paper = async (id, which) => {
      if (id === stuck) throw new Error('the RPC does not answer')
      return real(id, which)
    }
    expect(await verdicts(1)).toEqual([[other, false]])
    market.paper = real
    vi.useFakeTimers({ now: Date.now() + 6000, toFake: ['Date'] })
    try {
      expect(await verdicts(2)).toContainEqual([stuck, true])
    } finally {
      vi.useRealTimers()
    }
  })

  it('that many jobs were posted after the one in dispute, or that the judge was away', async () => {
    const early = await post(work)
    await judge.look()
    for (let i = 0; i < 45; i++) await post(work)
    // The job goes from posted to disputed while it is far below the latest twenty.
    const { terms } = await market.job(early.id)
    market.setPaper(early.id, 'result', sealResult('wrong', market.tag(early.id), terms.replyKey))
    market.set(early.id, 'disputed', { due_at: BigInt(now() + JUDGE_WITHIN) })
    market.setPaper(early.id, 'complaint', sealComplaint({ reason: '', job: early.full, replySecret: client.replyKey(terms.details).secret.toString(16) }, market.tag(early.id), market.judgeSeal.publicKey))
    expect(await verdicts(1, newJudge())).toEqual([[early.id, false]])
    market.set(early.id, 'disputed')
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ['Date'] })
    try {
      expect(await verdicts(2)).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a big job: small ones go first, only so many run at once, and one that takes too long is dropped', async () => {
    const big: Work = { kind: 'hash', input: 'x', rounds: 400_000_000 }
    for (let i = 0; i < 3; i++) await dispute(big, 'wrong')
    const small = await dispute(work, good)
    const log: string[] = []
    const j = newJudge({ atOnce: 2, workMs: 1500, log: (m) => log.push(m) })
    expect(await verdicts(1, j)).toEqual([[small, true]])
    await vi.waitFor(() => expect(log.filter((l) => l.includes('trying again later'))).toHaveLength(1), 5000)
    j.stop()
  })
})

describe('a verdict is final, so it is never given', () => {
  it('on papers that are not there: they may be there in a moment', async () => {
    for (const which of ['complaint', 'result'] as const) {
      const id = await dispute(work, which === 'result' ? good : 'wrong')
      const paper = await market.paper(id, which)
      market.setPaper(id, which, undefined)
      const j = newJudge()
      await j.look()
      await expect(j.read(await market.job(id))).rejects.toThrow('not there yet')
      expect(market.calls).not.toContain('judge')
      market.setPaper(id, which, paper)
      expect(await verdicts(1, newJudge())).toEqual([[id, which === 'result']])
      market.sent.length = 0
    }
  })

  it('on a result that is not the one the market has a hash of', async () => {
    const id = await dispute(work, good)
    market.set(id, 'disputed', { result: new Uint8Array(32) })
    await judge.look()
    expect(market.calls).toEqual(['post'])
    await expect(judge.read(await market.job(id))).rejects.toThrow('not the result that was delivered')
  })

  it('against a client whose complaint was sealed for the key that the judge had then', async () => {
    const before = market.judgeSeal
    const id = await dispute(work, 'wrong')
    market.judgeSeal = new FakeMarket().judgeSeal // the judge's key is replaced, and the job keeps the one it was posted with
    judge = newJudge()
    await judge.look()
    expect(market.calls).toEqual(['post'])
    await expect(judge.read(await market.job(id))).rejects.toThrow('a key that the judge had then')
    // With the old key at hand it is decided like any other.
    expect(await verdicts(1, newJudge({ sealKeys: [market.judgeSeal, before] }))).toEqual([[id, false]])
    // A complaint that nobody could read, although its key is there, is the client's own doing.
    const broken = await dispute(work, good)
    market.setPaper(broken, 'complaint', new Uint8Array(200))
    expect(await verdicts(2, newJudge())).toContainEqual([broken, true])
  })
})

describe('a host that hands a job back', () => {
  let host: HostClient
  beforeEach(async () => {
    host = new HostClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    await host.register('A host', 'A machine')
  })

  /** Our host wins a job, and the operator hands it this. */
  async function won(asked: Work, handed: (full: FullJob, tag: Uint8Array) => Uint8Array, summary?: string): Promise<number> {
    const { id, full } = await client.post({ work: asked, summary, budget: 100n })
    await host.bid(await market.job(id), { price: 1n, time: 60 })
    market.set(id, 'working', { winner: 0, price: 1n, time: 60, started_at: BigInt(now()), due_at: BigInt(now() + 60) })
    market.setPaper(id, 'handover', handed(full, market.tag(id)))
    return id
  }
  const honest = (full: FullJob, tag: Uint8Array) => sealHandover(full, tag, host.boxKey.publicKey)
  const answers = () => market.sent.filter((s) => s.fn === 'answer_claim').map(({ by, args }) => ({ by, args }))
  const by = () => market.judge.publicKey()

  it('has back what that cost, if it was not handed the job that was posted, although the job is over', async () => {
    const other: Work = { kind: 'primes', n: 999 }
    const cases = [
      await won(work, (full, tag) => honest({ ...full, work: other }, tag)),
      await won(work, () => new Uint8Array(100).fill(255)), // nothing that opens
      await won(work, (full, tag) => sealHandover(full, tag, client.replyKey(new Uint8Array(32)).publicKey)), // sealed for somebody else
      await won({ kind: 'primes', n: 200_000_000 }, honest, 'Count prime numbers, about 1 core-second of work.'),
    ]
    for (const id of cases) expect((await host.handBack(id)).claimed).toBe(true)
    expect((await market.job(cases[0])).state).toBe('missed')
    await newJudge().look() // also one that has just been started
    expect(answers()).toEqual(expect.arrayContaining(cases.map((id) => ({ by: by(), args: [id, 0, true] }))))
    await judge.look()
    expect(answers()).toHaveLength(cases.length) // and each is answered once
  })

  it('does not, if it was handed the right job, whatever it claims', async () => {
    const plain = await won(work, honest)
    expect((await host.handBack(plain)).claimed).toBe(false) // it does not even ask
    const [claims, garbage] = [await won(work, honest), await won(work, honest)]
    const letter = (await market.paper(claims, 'handover'))!
    await market.send(host.caller, calls.handBack(claims, sealClaim(await market.job(claims), market.tag(claims), 0, letter, host.boxKey)))
    // Neither if it does not show what it was handed, or shows it with another key.
    const other = client.replyKey(new Uint8Array(32))
    await market.send(host.caller, calls.handBack(garbage, sealClaim(await market.job(garbage), market.tag(garbage), 0, letter, other, 'I was handed nothing')))
    await judge.look()
    expect(answers()).toHaveLength(2)
    expect(answers()).toEqual(expect.arrayContaining([claims, garbage].map((id) => ({ by: by(), args: [id, 0, false] }))))
  })

  it('waits for a person if it has another reason', async () => {
    const id = await won({ kind: 'custom', text: 'Build me a house' }, honest, 'A small question')
    await host.handBack(id, 'This is no small question')
    await judge.look()
    await judge.look()
    expect(answers()).toEqual([])
    const { claims } = await judge.open()
    expect(claims.map((c) => [c.job.id, c.hostId])).toEqual([[id, 0]])
    expect(await judge.readClaim(claims[0])).toMatchObject({ reason: 'This is no small question', full: { work: { text: 'Build me a house' } } })
    await judge.answer(claims[0], { agree: true, why: 'a person decided' })
    expect(answers()).toEqual([{ by: by(), args: [id, 0, true] }])
    expect((await judge.open()).claims).toEqual([])
  })

  it('holds the judge up no longer than it can still be answered', async () => {
    const id = await won(work, (full, tag) => honest({ ...full, work: { kind: 'primes', n: 5 } }, tag))
    await host.handBack(id)
    vi.useFakeTimers({ now: Date.now() + (JUDGE_WITHIN + 60) * 1000, toFake: ['Date'] })
    try {
      await judge.look()
      expect(answers()).toEqual([])
      expect((await judge.open()).claims).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})
