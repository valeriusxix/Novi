import { mkdtempSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { xlmToStroops as xlm } from '@market/core'
import { Allowance } from './allowance.ts'
import { JobBook } from './book.ts'

describe('what an agent may lock', () => {
  it('is limited at once and in all, also for calls made side by side', async () => {
    const allowance = new Allowance(xlm('10'), xlm('25'))
    let locked = 0
    const lock = (amount: string) =>
      allowance.within(xlm(amount), 'the escrow', async () => {
        await new Promise((r) => setTimeout(r, 1))
        locked += Number(amount)
      })
    await expect(lock('10.0000001')).rejects.toThrow('the owner allows 10 XLM at once')
    const all = await Promise.allSettled([lock('10'), lock('10'), lock('10')])
    expect(all.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected'])
    await lock('5')
    await expect(lock('0.1')).rejects.toThrow('(25 XLM so far)')
    expect(locked).toBe(25)
  })

  it('counts what failed, as the money may be locked all the same', async () => {
    const allowance = new Allowance(xlm('10'), xlm('10'))
    const lost = async () => {
      throw new Error('no answer')
    }
    await expect(allowance.within(xlm('10'), 'the escrow', lost)).rejects.toThrow('no answer')
    await expect(allowance.within(1n, 'the escrow', lost)).rejects.toThrow('10 XLM so far')
  })
})

describe('the book of jobs', () => {
  it('keeps what only this agent knows, for its owner’s eyes only', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'book-')), 'agent')
    const note = { full: { work: { kind: 'custom' as const, text: 'a secret' }, salt: 'ab' }, budget: '5' }
    new JobBook(dir, 'CMARKET1', 'GAGENT01').add(3, note)
    expect(new JobBook(dir, 'CMARKET1', 'GAGENT01').get(3)).toEqual(note)
    expect(new JobBook(dir, 'CMARKET1', 'GAGENT02').get(3)).toBeUndefined()
    for (const path of [dir, ...readdirSync(dir).map((f) => join(dir, f))]) expect(statSync(path).mode & 0o077).toBe(0)
  })
})
