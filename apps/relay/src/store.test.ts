import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Keypair } from '@stellar/stellar-sdk'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { signReceipt, type SignedReceipt } from '../../../packages/core/src/index.ts'
import { FileStore, type SavedChannel, type SavedDue } from './store.ts'
import { newChannel } from './testkit.ts'

/** Review 4, finding 1: what the relay writes to disk, and what it makes of files a crash left behind. */

let dir: string
let log: string[]
let store: FileStore
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'market-store-'))
  log = []
  store = new FileStore(dir, (m) => log.push(m))
  await store.load()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const relay = Keypair.random()
const receipt = (channel: string, n: number): SignedReceipt =>
  signReceipt(relay, {
    v: 1,
    channel,
    job: `job-${n}`,
    hostId: 0,
    seconds: 1,
    pricePerSec: '5',
    amount: '5',
    cumulative: String(5 * n),
    startedAt: 1,
    endedAt: 2,
    jobHash: 'ab'.repeat(32),
    resultHash: 'cd'.repeat(32),
    outcome: 'done',
  })
const saved = (channel: string, over: Partial<SavedChannel> = {}): SavedChannel => ({
  v: 1,
  channel,
  commitmentKey: Keypair.random().publicKey(),
  deposited: '100',
  withdrawn: '0',
  cumulative: '10',
  sig: 'c2ln',
  lastUsedAt: 1,
  ...over,
})
const due = (id: string): SavedDue => ({ v: 1, id, job: 'job-1', kind: 'pay', hostId: 0, owner: 'G', seconds: 1, amount: '5', tries: 0 })
/** What another relay process finds in the same folder. */
const reload = () => new FileStore(dir, (m) => log.push(m)).load()
const channelFile = (name: string) => join(dir, 'channels', name)

describe('the state folder', () => {
  it('gives back what was saved, with receipts in order', async () => {
    const id = newChannel()
    const state = saved(id)
    const receipts = [receipt(id, 1), receipt(id, 2)]
    await store.saveChannel(state)
    await store.saveReceipts(id, receipts, 0)
    receipts.push(receipt(id, 3))
    await store.saveReceipts(id, receipts, 2) // only the new one is written
    await store.saveDue(due('job-1.pay'))
    expect(await reload()).toEqual({ channels: [{ state, receipts }], dues: [due('job-1.pay')] })

    await store.forgetDue('job-1.pay')
    await store.forgetChannel(id)
    expect(await reload()).toEqual({ channels: [], dues: [] })
    expect(readdirSync(join(dir, 'channels'))).toEqual([])
  })

  it('keeps everything readable by the relay only: vouchers are worth money and link channels to jobs', async () => {
    const id = newChannel()
    await store.saveChannel(saved(id))
    await store.saveReceipts(id, [receipt(id, 1)], 0)
    await store.saveDue(due('x'))
    for (const folder of ['channels', 'dues']) {
      expect(statSync(join(dir, folder)).mode & 0o777).toBe(0o700)
      for (const f of readdirSync(join(dir, folder))) expect(statSync(join(dir, folder, f)).mode & 0o777).toBe(0o600)
    }
  })

  it('drops half a receipt left by a crash, and adds the next one cleanly', async () => {
    const id = newChannel()
    await store.saveChannel(saved(id))
    await store.saveReceipts(id, [receipt(id, 1)], 0)
    appendFileSync(channelFile(`${id}.receipts`), JSON.stringify(receipt(id, 2)).slice(0, 80)) // no newline: the write was cut short
    const { channels } = await reload()
    expect(channels[0].receipts).toHaveLength(1)
    const next = [...channels[0].receipts, receipt(id, 2)]
    await store.saveReceipts(id, next, 1)
    expect((await reload()).channels[0].receipts).toEqual(next)
    expect(log).toEqual([])
  })

  it('sets a damaged channel aside with its receipts, says so, and still loads the others', async () => {
    const [good, bad, badReceipts] = [newChannel(), newChannel(), newChannel()]
    for (const id of [good, bad, badReceipts]) {
      await store.saveChannel(saved(id))
      await store.saveReceipts(id, [receipt(id, 1)], 0)
    }
    writeFileSync(channelFile(`${bad}.json`), '{"v":1,"channel":')
    writeFileSync(channelFile(`${badReceipts}.receipts`), 'garbage\n')
    writeFileSync(join(dir, 'dues', 'y.json'), '{}')
    const { channels, dues } = await reload()
    expect(channels.map((c) => c.state.channel)).toEqual([good])
    expect(dues).toEqual([])
    expect(log.filter((l) => l.startsWith('STATE FILE DAMAGED'))).toHaveLength(3)
    // Nothing is thrown away: an operator can still look at it.
    const left = readdirSync(join(dir, 'channels'))
    for (const id of [bad, badReceipts]) expect(left).toEqual(expect.arrayContaining([`${id}.json.damaged`, `${id}.receipts.damaged`]))
  })

  it('replaces a file as a whole, so a crash while writing leaves the old one', async () => {
    const id = newChannel()
    await store.saveChannel(saved(id, { cumulative: '10' }))
    writeFileSync(channelFile(`${id}.json.abcdef.tmp`), '{"half":') // what a crash in the middle of the next write leaves
    const { channels } = await reload()
    expect(channels[0].state.cumulative).toBe('10')
    expect(readdirSync(join(dir, 'channels'))).toEqual([`${id}.json`]) // and the leftover is cleaned up
  })

  it('does not write what a job was about', async () => {
    const id = newChannel()
    const host = { id: 0, owner: 'G', hostKey: 'G', pricePerSec: '5', hardware: 'cpu', verified: true }
    await store.saveChannel(saved(id, { job: { jobId: 'j', jobHash: 'ab'.repeat(32), host, hostUrl: 'http://h', cumulativeAtStart: '0', paidSeconds: 1, createdAt: 1, startedAt: 1 } }))
    const text = readFileSync(channelFile(`${id}.json`), 'utf8')
    expect(text).toContain('jobHash')
    expect(text).not.toMatch(/"spec"|"output"/)
  })
})
