import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { receiptProblem, type SignedReceipt, type TxRef } from '../../../packages/core/src/index.ts'
import { errText } from './util.ts'

/**
 * What the relay must not lose in a restart: the vouchers it can still
 * collect, the receipts it still has to anchor, the job it is metering, and
 * what it owes to hosts. Without a store the relay keeps all this in memory.
 *
 * A job ends in this order: its payouts are saved, then its receipt, then the
 * channel without the job, and only then do the payouts start. So after a
 * crash at any point, a receipt without a saved payout means the payout was
 * made, and it is never made again.
 */

/** Amounts are stroops as decimal strings, signatures are base64. */
export interface SavedChannel {
  v: 1
  channel: string
  commitmentKey: string
  deposited: string
  withdrawn: string
  cumulative: string
  sig?: string
  lastUsedAt: number
  /** The relay was asked to close the channel and has not finished doing so. */
  closeWanted?: boolean
  closeTx?: string
  closed?: ClosedChannel
  closedAt?: number
  job?: SavedJob
}

/** The running job of a channel. Its spec and output are job contents, so they are not written to disk. */
export interface SavedJob {
  jobId: string
  jobHash: string
  host: { id: number; owner: string; hostKey: string; pricePerSec: string; hardware: string; verified: boolean }
  hostUrl: string
  cumulativeAtStart: string
  sigAtStart?: string
  paidSeconds: number
  createdAt: number
  startedAt: number
}

export interface ClosedChannel {
  closeTx?: string
  anchorTx?: string
  root: string
  count: number
  total: string
}

/** One transaction owed after a job: recording it in the registry, or paying the host's owner. */
export interface SavedDue {
  v: 1
  id: string
  job: string
  kind: 'record' | 'pay'
  hostId: number
  owner: string
  seconds: number
  amount: string
  tries: number
  /** The transaction sent for this, whose outcome is not known yet. */
  sent?: TxRef
  /** Why the relay stopped trying. The file stays for the operator to look at, and a restart tries again. */
  gaveUp?: string
}

export interface RelayStore {
  load(): Promise<{ channels: { state: SavedChannel; receipts: SignedReceipt[] }[]; dues: SavedDue[] }>
  saveChannel(state: SavedChannel): Promise<void>
  /** Save a channel's receipts. The first `saved` of them were saved before. */
  saveReceipts(channel: string, receipts: SignedReceipt[], saved: number): Promise<void>
  forgetChannel(channel: string): Promise<void>
  saveDue(due: SavedDue): Promise<void>
  forgetDue(id: string): Promise<void>
}

/** Make a rename or a new file in `dir` survive a power cut. Not every platform can open a folder; there it is skipped. */
async function syncDir(dir: string): Promise<void> {
  const d = await open(dir, 'r').catch(() => undefined)
  if (!d) return
  try {
    await d.sync()
  } catch {
    // not supported here
  } finally {
    await d.close()
  }
}

/** Replace a file in one step: a reader or a crash sees the old text or the new one, never half of it. */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  const f = await open(tmp, 'wx', 0o600)
  try {
    await f.writeFile(text)
    await f.sync()
  } catch (e) {
    await f.close()
    await rm(tmp, { force: true })
    throw e
  }
  await f.close()
  await rename(tmp, path)
  await syncDir(dirname(path))
}

const AMOUNT = /^(0|[1-9]\d{0,38})$/

function checkChannel(value: unknown, channel: string): SavedChannel {
  const s = value as SavedChannel
  const ok =
    s?.v === 1 &&
    s.channel === channel &&
    typeof s.commitmentKey === 'string' &&
    [s.deposited, s.withdrawn, s.cumulative].every((a) => AMOUNT.test(a)) &&
    (s.job === undefined || (typeof s.job.jobId === 'string' && AMOUNT.test(s.job.cumulativeAtStart) && AMOUNT.test(s.job.host?.pricePerSec)))
  if (!ok) throw new Error('not a saved channel')
  return s
}

function checkDue(value: unknown, id: string): SavedDue {
  const d = value as SavedDue
  if (d?.v !== 1 || d.id !== id || (d.kind !== 'record' && d.kind !== 'pay') || !AMOUNT.test(d.amount)) throw new Error('not a saved payout')
  return d
}

/**
 * Keeps the state as files in one folder, readable only by the relay's user:
 * `channels/<id>.json` (replaced as a whole at every voucher),
 * `channels/<id>.receipts` (one receipt a line, only ever added to) and
 * `dues/<id>.json`.
 */
export class FileStore implements RelayStore {
  private channels: string
  private dues: string
  /** Channels whose last receipts write failed, so the file may end in half a line. */
  private rewrite = new Set<string>()

  constructor(
    dir: string,
    private log: (msg: string) => void = (m) => console.error(m),
  ) {
    this.channels = join(dir, 'channels')
    this.dues = join(dir, 'dues')
  }

  async load() {
    for (const dir of [this.channels, this.dues]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700)
      // A crash while writing leaves the new text unfinished; the old file is still whole.
      for (const name of await readdir(dir)) if (name.endsWith('.tmp')) await rm(join(dir, name), { force: true })
    }
    const channels: { state: SavedChannel; receipts: SignedReceipt[] }[] = []
    for (const name of await readdir(this.channels)) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      const path = join(this.channels, name)
      await this.guard([path, this.receiptsPath(id)], async () => {
        const state = checkChannel(JSON.parse(await readFile(path, 'utf8')), id)
        channels.push({ state, receipts: await this.loadReceipts(id) })
      })
    }
    const dues: SavedDue[] = []
    for (const name of await readdir(this.dues)) {
      if (!name.endsWith('.json')) continue
      const path = join(this.dues, name)
      await this.guard([path], async () => {
        dues.push(checkDue(JSON.parse(await readFile(path, 'utf8')), name.slice(0, -'.json'.length)))
      })
    }
    return { channels, dues }
  }

  /** One damaged file must not keep the relay from starting: set it and what belongs to it aside, and say so. */
  private async guard(paths: string[], read: () => Promise<void>): Promise<void> {
    try {
      await read()
    } catch (e) {
      this.log(`STATE FILE DAMAGED: ${paths[0]} (${errText(e)}). It is set aside as *.damaged and the relay goes on without it`)
      for (const path of paths) await rename(path, `${path}.damaged`).catch(() => undefined) // there may be no such file
    }
  }

  private async loadReceipts(channel: string): Promise<SignedReceipt[]> {
    const path = this.receiptsPath(channel)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw e
    }
    const lines = text.split('\n')
    const torn = lines.pop() !== '' // every whole line ends in a newline
    const receipts = lines.map((line, i) => {
      const r: unknown = JSON.parse(line)
      const problem = receiptProblem(r)
      if (problem) throw new Error(`receipt ${i + 1}: ${problem}`)
      return r as SignedReceipt
    })
    // The crash came while the last receipt was being added. The job it was for is still open in the channel's file.
    if (torn) await writeFileAtomic(path, this.receiptLines(receipts))
    return receipts
  }

  private receiptsPath = (channel: string) => join(this.channels, `${channel}.receipts`)
  private receiptLines = (receipts: SignedReceipt[]) => receipts.map((r) => `${JSON.stringify(r)}\n`).join('')

  saveChannel(state: SavedChannel): Promise<void> {
    return writeFileAtomic(join(this.channels, `${state.channel}.json`), JSON.stringify(state))
  }

  async saveReceipts(channel: string, receipts: SignedReceipt[], saved: number): Promise<void> {
    const path = this.receiptsPath(channel)
    if (saved === 0 || this.rewrite.has(channel)) {
      await writeFileAtomic(path, this.receiptLines(receipts))
      this.rewrite.delete(channel)
      return
    }
    try {
      const f = await open(path, 'a', 0o600)
      try {
        await f.writeFile(this.receiptLines(receipts.slice(saved)))
        await f.sync()
      } finally {
        await f.close()
      }
    } catch (e) {
      this.rewrite.add(channel)
      throw e
    }
  }

  async forgetChannel(channel: string): Promise<void> {
    // The channel's file first: receipts alone are ignored when loading, a channel without its receipts would not be.
    await rm(join(this.channels, `${channel}.json`), { force: true })
    await rm(this.receiptsPath(channel), { force: true })
    this.rewrite.delete(channel)
  }

  saveDue(due: SavedDue): Promise<void> {
    return writeFileAtomic(join(this.dues, `${due.id}.json`), JSON.stringify(due))
  }

  async forgetDue(id: string): Promise<void> {
    await rm(join(this.dues, `${id}.json`), { force: true })
    await syncDir(this.dues)
  }
}
