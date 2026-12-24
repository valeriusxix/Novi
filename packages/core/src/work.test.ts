import { describe, expect, it } from 'vitest'
import { best, rawScore, score } from './score.ts'
import { sealKeyFrom } from './seal.ts'
import { openLetter, sealLetter } from './letter.ts'
import { asResult, canonical, detailsHash, MAX_JOB, MAX_PAPER, openComplaint, openHandover, openJob, openOwnJob, openResult, REASON_BYTES, RESULT_BYTES, sealComplaint, sealHandover, sealJob, sealResult, WORK_LIMITS, workProblem, type FullJob, type Work } from './work.ts'

const key = (n: number) => sealKeyFrom(new Uint8Array(32).fill(n))
const [operator, host, client, judge] = [1, 2, 3, 4].map(key)
const tag = new Uint8Array(32).fill(7)
const [mine, other] = [5, 6].map((n) => new Uint8Array(32).fill(n))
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
    const toOperator = sealJob(job, 'GCLIENT', operator.publicKey, mine)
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

  it('hold a job and nothing besides, so that its winner sees all that the judge will', () => {
    for (const [work, more] of [
      [{ kind: 'custom', text: 'Count to ten' }, { also: 'in Latin, or it is wrong' }],
      [{ kind: 'primes', n: 10 }, { input: 'x' }],
      [{ kind: 'hash', input: 'x', rounds: 1 }, { __proto__x: [[1]] }],
      [{ kind: 'generate', prompt: 'x', maxTokens: 1 }, { text: 'x' }],
    ] as [Work, object][]) {
      expect(workProblem(work)).toBeNull()
      const hides = { work: { ...work, ...more } as Work, salt: job.salt }
      expect(workProblem(hides.work)).toContain(Object.keys(more)[0])
      expect(openJob(sealJob(hides, 'GCLIENT', operator.publicKey, mine), 'GCLIENT', detailsHash(hides), operator)).toBeUndefined()
      expect(openHandover(sealHandover(hides, tag, host.publicKey), tag, host)).toBeUndefined()
    }
  })

  it('with a result that is nested very deep open as text, so that the client can still look at it', () => {
    const open = (text: string) => openResult(sealLetter(text, `result ${Buffer.from(tag).toString('hex')}`, client.publicKey), tag, client)!.output
    const nested = (n: number) => '['.repeat(n) + ']'.repeat(n)
    for (const text of [nested(4000), '{"a":'.repeat(1000) + '1' + '}'.repeat(1000), `["]]]]",${nested(33)}]`]) {
      const output = open(text)
      expect(output).toBe(text)
      // As the site and the MCP server set it out.
      expect(JSON.stringify(output, null, 2).length).toBeLessThan(20_000)
    }
    // What anybody would hand in is not touched, and neither are brackets that are only text.
    for (const output of [{ rows: [[1, { a: [2] }]] }, { code: nested(500) }, ['\\"[', '\\'.repeat(9)], Array(500).fill([[]])]) expect(open(JSON.stringify(output))).toEqual(output)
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

  it('let a client read its own job again, and nobody else', () => {
    const letter = sealJob(job, 'GCLIENT', operator.publicKey, mine)
    const read = (secret: Uint8Array, details = detailsHash(job), who = 'GCLIENT') => openOwnJob(letter, who, details, operator.publicKey, secret)
    expect(read(mine)).toEqual(job)
    expect(read(other)).toBeUndefined()
    expect(read(mine, new Uint8Array(32))).toBeUndefined()
    expect(read(mine, detailsHash(job), 'GOTHER')).toBeUndefined()
    // No two jobs share a key, or one of them would give the other away.
    const next = { ...job, salt: 'cd'.repeat(32) }
    expect(sealJob(next, 'GCLIENT', operator.publicKey, mine).slice(0, 32)).not.toEqual(letter.slice(0, 32))
  })

  it('always have room for a complaint, however long the job is, and say so if not', () => {
    // What takes the most room for its length: quotes and control characters, and letters that are not in ASCII.
    for (const c of ['x', '"', '\u0001', 'é', '月', '🌘']) {
      const size = (n: number) => ({ kind: 'custom', text: c.repeat(n) }) as Work
      let n = 1
      while (n * c.length < WORK_LIMITS.textMax && workProblem(size(n + 1)) === null) n++
      const full = { work: size(n), salt: job.salt }
      expect(sealJob(full, 'G'.repeat(56), operator.publicKey, mine).length, c).toBeLessThanOrEqual(MAX_JOB)
      expect(sealHandover(full, tag, host.publicKey).length).toBeLessThanOrEqual(MAX_PAPER)
      const complaint = { reason: 'x'.repeat(REASON_BYTES - 2), job: full, replySecret: 'f'.repeat(64) }
      const letter = sealComplaint(complaint, tag, judge.publicKey)
      expect(letter.length).toBeLessThanOrEqual(MAX_PAPER)
      expect(openComplaint(letter, tag, judge)).toEqual(complaint)
    }
    expect(workProblem({ kind: 'custom', text: '月'.repeat(2000) })).toMatch(/bytes/)
    expect(() => sealComplaint({ reason: '月'.repeat(1001), job, replySecret: '1' }, tag, judge.publicKey)).toThrow(/room for 3000/)
    expect(sealResult('x'.repeat(RESULT_BYTES - 2), tag, client.publicKey)).toHaveLength(MAX_PAPER)
    expect(() => sealResult('x'.repeat(RESULT_BYTES - 1), tag, client.publicKey)).toThrow(/behind a link/)
  })

  it('a job that makes no sense does not open', () => {
    const bad = { ...job, work: { kind: 'primes', n: 1 } } as FullJob
    expect(openJob(sealJob(bad, 'G', operator.publicKey, mine), 'G', detailsHash(bad), operator)).toBeUndefined()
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

  it('has results that count however they are written, and nothing else counts as one', () => {
    const digest = 'ab'.repeat(32)
    const [primes, hash, generate, custom]: Work[] = [{ kind: 'primes', n: 1000 }, { kind: 'hash', input: '', rounds: 2 }, { kind: 'generate', prompt: 'x', maxTokens: 1 }, { kind: 'custom', text: 'x' }]
    for (const said of [168, '168', ' 168 ', { primes: 168 }, { n: 1000, primes: 168 }, '{"n":1000,"primes":168}']) expect(asResult(primes, said)).toEqual({ n: 1000, primes: 168 })
    for (const said of ['about 168', '', -1, 1.5, '1e400', null, undefined, [], { n: 5, primes: 3 }, { primes: '168' }]) expect(asResult(primes, said), JSON.stringify(said)).toBeUndefined()
    for (const said of [digest, digest.toUpperCase(), ` ${digest}\n`, { digest }, { rounds: 2, digest }]) expect(asResult(hash, said)).toEqual({ rounds: 2, digest })
    expect(asResult(hash, '1'.repeat(64))).toEqual({ rounds: 2, digest: '1'.repeat(64) })
    for (const said of ['ab', 5, { rounds: 3, digest }, `${digest}0`]) expect(asResult(hash, said)).toBeUndefined()
    expect(asResult(generate, 'The Moon')).toEqual({ text: 'The Moon' })
    expect(asResult(generate, { model: 'm', text: '' })).toEqual({ model: 'm', text: '' })
    expect(asResult(generate, ' ')).toBeUndefined()
    expect(asResult(custom, 'Titan')).toBe('Titan')
    expect(asResult(custom, [1, 2])).toEqual([1, 2])
    for (const said of ['', '  ', null, undefined]) expect(asResult(custom, said)).toBeUndefined()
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
