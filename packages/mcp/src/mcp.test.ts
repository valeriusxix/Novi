import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { describe, expect, it } from 'vitest'
import { xlmToStroops as xlm } from '@market/core'
import { Allowance } from './allowance.ts'
import { JobBook } from './book.ts'

const newFile = () => join(mkdtempSync(join(tmpdir(), 'agent-')), 'agent', 'file.json')

describe('what an agent may lock', () => {
  it('is limited at once and in all, also for calls made side by side', async () => {
    const allowance = new Allowance(newFile(), xlm('10'), xlm('25'))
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
    const allowance = new Allowance(newFile(), xlm('10'), xlm('10'))
    const lost = async () => {
      throw new Error('no answer')
    }
    await expect(allowance.within(xlm('10'), 'the escrow', lost)).rejects.toThrow('no answer')
    await expect(allowance.within(1n, 'the escrow', lost)).rejects.toThrow('10 XLM so far')
  })
})

it('what an agent has locked still counts after a restart', async () => {
  const file = newFile()
  const done = async () => undefined
  await new Allowance(file, xlm('10'), xlm('15')).within(xlm('10'), 'the escrow', done)
  const again = new Allowance(file, xlm('10'), xlm('15'))
  await expect(again.within(xlm('10'), 'the escrow', done)).rejects.toThrow('10 XLM so far')
  await again.within(xlm('5'), 'the escrow', done)
  expect(again.locked).toBe(xlm('15'))
  writeFileSync(file, '{"loc')
  await expect(again.within(1n, 'the escrow', done)).rejects.toThrow() // rather than start from nothing
})

describe('the book of jobs', () => {
  it('keeps what only this agent knows, for its owner’s eyes only', () => {
    const file = newFile()
    const dir = dirname(file)
    const note = { full: { work: { kind: 'custom' as const, text: 'a secret' }, salt: 'ab' }, budget: '5' }
    new JobBook(file).add(3, note)
    expect(new JobBook(file).get(3)).toEqual(note)
    expect(new JobBook(newFile()).get(3)).toBeUndefined()
    for (const path of [dir, ...readdirSync(dir).map((f) => join(dir, f))]) expect(statSync(path).mode & 0o077).toBe(0)
  })
})

describe('the server', () => {
  it('tells the app which tools only look, and which cannot be undone', async () => {
    const agent = new Client({ name: 'test', version: '1' })
    const env = { MARKET_CONTRACT: StrKey.encodeContract(Buffer.alloc(32, 7)), MARKET_AGENT_SECRET: Keypair.random().secret(), MARKET_AGENT_DIR: dirname(newFile()) }
    await agent.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../bin/market-mcp.mjs', import.meta.url))], env }))
    const { tools } = await agent.listTools()
    await agent.close()
    const those = (hint: 'readOnlyHint' | 'destructiveHint') => tools.filter((t) => t.annotations?.[hint]).map((t) => t.name).sort()
    expect(those('readOnlyHint')).toEqual(['job_status', 'list_jobs', 'read_won_job'])
    expect(those('destructiveHint')).toEqual(['approve_result', 'bid', 'deliver_result', 'hand_back_job', 'join_as_host', 'post_job', 'reject_result'])
  }, 20_000)
})
