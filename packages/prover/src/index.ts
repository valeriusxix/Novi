import { Worker } from 'node:worker_threads'
import type { Limits, OpenedOffer } from '@market/core'

/** Bids one job takes. The circuit is made for this many. */
export const SLOTS = 16

/** One of the job's places, in the order the bids came. `out` is the commitment of a bid that takes no part. */
export type Slot = { hostId: number; rating: number } & ({ opened: OpenedOffer } | { out: Uint8Array })

export interface Proven {
  /** The winner's place, or undefined if no offer was within the limits. */
  winner?: number
  /** The winner's offer (zeros without a winner). */
  price: bigint
  time: number
  /** 256 bytes, as the market contract takes it. */
  proof: Uint8Array
}

const HEAD = 111
const PER_SLOT = 83
const OUTPUT = 1 + 8 + 4 + 256

/**
 * Picks the winner by the market's rules and proves it. The rules are in
 * zk/circuit, so what is claimed and what is proved cannot differ.
 */
export class Prover {
  private worker?: Worker
  private waiting = new Map<number, { resolve: (v: Uint8Array) => void; reject: (e: Error) => void }>()
  private nextId = 0

  private start(): Worker {
    const worker = new Worker(new URL('./worker.mjs', import.meta.url), { execArgv: [] })
    worker.unref() // it does not keep the process alive by itself
    const fail = (e: Error) => {
      if (this.worker === worker) this.worker = undefined // the next proof starts a new one
      for (const w of this.waiting.values()) w.reject(e)
      this.waiting.clear()
    }
    worker.on('error', fail)
    worker.on('exit', (code) => fail(new Error(`the prover ended (code ${code})`)))
    worker.on('message', ({ id, output, error }: { id: number; output?: Uint8Array; error?: string }) => {
      const w = this.waiting.get(id)
      this.waiting.delete(id)
      if (this.waiting.size === 0) worker.unref()
      if (output) w?.resolve(output)
      else w?.reject(new Error(error))
    })
    return worker
  }

  async prove(job: { tag: Uint8Array; limits: Limits; budgetSalt: Uint8Array; slots: Slot[] }): Promise<Proven> {
    if (job.slots.length > SLOTS) throw new Error(`a job has at most ${SLOTS} bids`)
    const { budget, maxTime, weights } = job.limits
    const input = new Uint8Array(HEAD + SLOTS * PER_SLOT)
    const view = new DataView(input.buffer)
    /** A number of up to 32 bytes, so that it ends at `end`. */
    const put = (bytes: Uint8Array, end: number) => input.set(bytes, end - bytes.length)
    globalThis.crypto.getRandomValues(input.subarray(0, 32))
    put(job.tag, 64)
    view.setBigUint64(64, budget)
    put(job.budgetSalt, 104)
    view.setUint32(104, maxTime)
    input.set([weights.price, weights.rating, weights.time], 108)
    job.slots.forEach((slot, i) => {
      const at = HEAD + i * PER_SLOT
      view.setUint32(at + 1, slot.hostId)
      view.setUint16(at + 5, slot.rating)
      if ('opened' in slot) {
        input[at] = 1
        view.setBigUint64(at + 7, slot.opened.price)
        view.setUint32(at + 15, slot.opened.time)
        put(slot.opened.salt, at + 51)
      } else {
        input[at] = 2
        put(slot.out, at + 83)
      }
    })
    const out = await this.run(input)
    const answer = new DataView(out.buffer)
    return {
      winner: out[0] < SLOTS ? out[0] : undefined,
      price: answer.getBigUint64(1),
      time: answer.getUint32(9),
      proof: out.slice(13),
    }
  }

  private run(input: Uint8Array): Promise<Uint8Array> {
    this.worker ??= this.start()
    const { worker } = this
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      worker.ref()
      worker.postMessage({ id, input, outputBytes: OUTPUT })
    })
  }

  async close(): Promise<void> {
    await this.worker?.terminate()
  }
}
