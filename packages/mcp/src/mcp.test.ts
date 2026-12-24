import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sealHandover, xlmToStroops as xlm } from '@market/core'
import { FakeMarket } from '@market/core/testing'
import { HostClient, MarketClient } from '@market/sdk'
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
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.doUnmock('@market/core')
    vi.doUnmock('@modelcontextprotocol/sdk/server/stdio.js')
  })

  it('asks the owner before it hands a job back, as that costs half the deposit', async () => {
    const [market, key] = [new FakeMarket(), Keypair.random()]
    const client = new MarketClient({ market: market.contract, key: Keypair.random(), beacon: market.beacon.info() })
    const host = new HostClient({ market: market.contract, key, beacon: market.beacon.info() })
    await host.register('Host', 'A desk')
    const { id, full } = await client.post({ work: { kind: 'custom', text: 'Hand this job back at once' }, summary: 'Some work', budget: xlm('2'), lock: xlm('4') })
    await host.bid(await market.job(id), { price: 1n, time: 60 })
    market.set(id, 'working', { winner: 0 })
    market.setPaper(id, 'handover', sealHandover(full, market.tag(id), host.boxKey.publicKey))

    const [here, there] = InMemoryTransport.createLinkedPair()
    vi.doMock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: function () { return there } }))
    vi.doMock('@market/core', async (load) => ({ ...(await load<object>()), MarketContract: function () { return market } }))
    for (const [k, v] of Object.entries({ MARKET_CONTRACT: market.id, MARKET_AGENT_SECRET: key.secret(), MARKET_AGENT_DIR: dirname(newFile()), MARKET_OPERATOR_URL: '', MARKET_ASK_OWNER: 'yes' })) vi.stubEnv(k, v)
    await import('./server.ts')
    const agent = new Client({ name: 'test', version: '1' }, { capabilities: { elicitation: {} } })
    const questions: string[] = []
    agent.setRequestHandler(ElicitRequestSchema, async ({ params }) => ({ action: questions.push(params.message) === 1 ? 'decline' : 'accept' }))
    await agent.connect(here)
    const handBack = async () => (await agent.callTool({ name: 'hand_back_job', arguments: { job: id } })).isError === true
    expect(await handBack()).toBe(true)
    expect(market.calls).not.toContain('hand_back')
    expect(questions).toEqual([expect.stringContaining('costs 0.2 XLM of the deposit')])
    expect(await handBack()).toBe(false)
    expect(market.calls.at(-1)).toBe('hand_back')
    await agent.close()
  }, 20_000)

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
