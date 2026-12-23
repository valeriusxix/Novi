import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { runWork } from './index.ts'

describe('running work', { timeout: 30_000 }, () => {
  it('counts primes right at every size, a piece at a time', async () => {
    const counts: [number, number][] = [[2, 1], [3, 2], [100, 25], [524_290, 43_390], [2_000_000, 148_933]]
    const done = await Promise.all(counts.map(([n]) => runWork({ kind: 'primes', n })))
    expect(done).toEqual(counts.map(([n, primes]) => ({ n, primes })))
  })

  it('computes a chain of hashes', async () => {
    const twice = createHash('sha256').update(createHash('sha256').update('moon').digest()).digest('hex')
    expect(await runWork({ kind: 'hash', input: 'moon', rounds: 2 })).toEqual({ rounds: 2, digest: twice })
  })

  it('stops when told to', async () => {
    await expect(runWork({ kind: 'hash', input: '', rounds: 2_000_000_000 }, { signal: AbortSignal.timeout(300) })).rejects.toThrow(/timeout/i)
  })

  it('refuses what it cannot do', async () => {
    await expect(runWork({ kind: 'generate', prompt: 'Hi', maxTokens: 1 })).rejects.toThrow(/no model/)
    await expect(runWork({ kind: 'custom', text: 'Fix my bicycle' })).rejects.toThrow(/not for a machine/)
    await expect(runWork({ kind: 'primes', n: 1 })).rejects.toThrow(/whole number/)
  })
})
