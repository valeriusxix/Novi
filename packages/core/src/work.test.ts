import { describe, expect, it } from 'vitest'
import { best, rawScore, score } from './score.ts'
import { sealKeyFrom } from './seal.ts'
import { openLetter, sealLetter } from './letter.ts'
import { canonical, detailsHash, openComplaint, openHandover, openJob, openResult, sealComplaint, sealHandover, sealJob, sealResult, workProblem, type FullJob } from './work.ts'

const key = (n: number) => sealKeyFrom(new Uint8Array(32).fill(n))
const [operator, host, client, judge] = [1, 2, 3, 4].map(key)
const tag = new Uint8Array(32).fill(7)
const job: FullJob = { work: { kind: 'custom', text: 'Render the attached scene' }, salt: 'ab'.repeat(32) }

describe('letters', () => {
  it('open for their reader and for nobody else', () => {
    const letter = sealLetter('hello', 'a job', host.publicKey)
    expect(openLetter(letter, 'a job', host)).toBe('hello')
    expect(openLetter(letter, 'a job', client)).toBeUndefined()
    expect(openLetter(letter, 'another job', host)).toBeUndefined()
    for (const at of [0, 40, letter.length - 1]) {
      const changed = letter.slice()
      changed[at] ^= 1
      expect(openLetter(changed, 'a job', host)).toBeUndefined()
    }
    expect(openLetter(new Uint8Array(3), 'a job', host)).toBeUndefined()
    expect(() => sealLetter('hello', 'a job', new Uint8Array(32))).toThrow()
  })

  it('carry a job from client to operator to winner, and its result back', () => {
    const toOperator = sealJob(job, 'GCLIENT', operator.publicKey)
    expect(openJob(toOperator, 'GCLIENT', detailsHash(job), operator)).toEqual(job)
    // Copied into somebody else's job it does not open.
    expect(openJob(toOperator, 'GOTHER', detailsHash(job), operator)).toBeUndefined()
    expect(openHandover(sealHandover(job, tag, host.publicKey), tag, host)).toEqual(job)
    for (const output of [{ primes: 5 }, 'text', null, [1, 2]]) {
      expect(openResult(sealResult(output, tag, client.publicKey), tag, client)).toEqual({ output })
    }
    expect(openResult(sealResult(1, tag, client.publicKey), new Uint8Array(32), client)).toBeUndefined()
    const complaint = { reason: 'It is empty', job, replySecret: '12' }
    expect(openComplaint(sealComplaint(complaint, tag, judge.publicKey), tag, judge)).toEqual(complaint)
    expect(openComplaint(sealComplaint(complaint, tag, judge.publicKey), tag, host)).toBeUndefined()
  })

  it('a complaint that is not one does not open either', () => {
    const letter = (text: string) => openComplaint(sealLetter(text, `complaint ${Buffer.from(tag).toString('hex')}`, judge.publicKey), tag, judge)
    const good = { reason: '', job, replySecret: '1' }
    expect(letter(JSON.stringify(good))).toEqual(good)
    for (const bad of [null, 5, 'x', [], {}, { ...good, reason: undefined }, { ...good, replySecret: 1 }, { ...good, job: null }, { ...good, job: {} }, { ...good, job: { ...job, salt: ['ab'.repeat(32)] } }, { ...good, job: { ...job, work: { kind: 'primes' } } }]) {
      expect(letter(JSON.stringify(bad)), JSON.stringify(bad)).toBeUndefined()
    }
    expect(letter('{')).toBeUndefined()
  })

  it('a job that makes no sense does not open', () => {
    const bad = { ...job, work: { kind: 'primes', n: 1 } } as FullJob
    expect(openJob(sealJob(bad, 'G', operator.publicKey), 'G', detailsHash(bad), operator)).toBeUndefined()
  })
})

describe('the work', () => {
  it('is checked', () => {
    expect(workProblem({ kind: 'primes', n: 100 })).toBeNull()
    expect(workProblem({ kind: 'custom', text: 'x' })).toBeNull()
    for (const bad of [null, 5, {}, { kind: 'dance' }, { kind: 'primes', n: 1.5 }, { kind: 'primes', n: 1e12 }, { kind: 'hash', input: 5, rounds: 1 }, { kind: 'custom', text: '' }, { kind: 'custom', text: 'x'.repeat(5000) }]) {
      expect(workProblem(bad)).toEqual(expect.any(String))
    }
  })

  it('has one hash however it is written, and another one with another salt', () => {
    expect(canonical({ b: 1, a: [{ d: 2, c: undefined }] })).toBe('{"a":[{"d":2}],"b":1}')
    const other = { salt: job.salt, work: { text: 'Render the attached scene', kind: 'custom' as const } }
    expect(detailsHash(other)).toEqual(detailsHash(job))
    expect(detailsHash({ ...job, salt: 'cd'.repeat(32) })).not.toEqual(detailsHash(job))
  })
})

describe('the score', () => {
  const limits = { budget: 100n, maxTime: 1000, weights: { price: 50, rating: 30, time: 20 } }
  const offer = (price: number, time: number, rating = 500) => ({ offer: { price: BigInt(price), time }, rating })

  it('runs from 0 to 100', () => {
    expect(score({ price: 0n, time: 0 }, 1000, limits)).toBe(100)
    expect(score({ price: 100n, time: 1000 }, 0, limits)).toBe(0)
    expect(score({ price: 50n, time: 500 }, 500, limits)).toBe(50)
    expect(score({ price: 0n, time: 0 }, 1000, { ...limits, budget: 0n })).toBe(0)
  })

  it('picks the best offer within the limits, and the earlier of two that are level', () => {
    expect(best([offer(40, 900), offer(45, 100), offer(101, 1), offer(1, 1001)], limits)).toBe(1)
    expect(best([offer(40, 100, 200), undefined, offer(40, 100, 900)], limits)).toBe(2)
    expect(best([undefined, offer(40, 100), offer(40, 100)], limits)).toBe(1)
    expect(best([offer(101, 1), undefined], limits)).toBeUndefined()
    expect(rawScore({ price: 40n, time: 100 }, 500, limits)).toBe(1000n * (50n * 60n * 1000n + 20n * 900n * 100n) + 30n * 500n * 100n * 1000n)
  })
})
