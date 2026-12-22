import { Worker } from 'node:worker_threads'
import type { OpenedBid } from '../../core/src/index.ts'

/** Bids one auction takes. The circuit is made for this many. */
export const SLOTS = 8

/** One place in an auction, in the order the bids came. */
export type Slot = { hostId: number; opened: OpenedBid } | { hostId: number; unreadable: Uint8Array /* its commitment */ }

export interface Cleared {
  /** The winner's place, or undefined if every bid was above the maximum. */
  winner?: number
  /** What the winner is paid per second (0 without a winner). */
  price: bigint
  /** 256 bytes, as the market contract takes it. */
  proof: Uint8Array
}

const HEAD = 72
const PER_SLOT = 77
const OUTPUT = 1 + 8 + 256

/**
 * Clears auctions by the rules and proves it: the lowest price wins, and is
 * paid what the runner-up asked. The rules are in zk/circuit, so what is
 * claimed and what is proved cannot differ.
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

  async prove(auction: { tag: Uint8Array; maxPrice: bigint; slots: Slot[] }): Promise<Cleared> {
    if (auction.slots.length > SLOTS) throw new Error(`an auction has at most ${SLOTS} bids`)
    const input = new Uint8Array(HEAD + SLOTS * PER_SLOT)
    const view = new DataView(input.buffer)
    globalThis.crypto.getRandomValues(input.subarray(0, 32))
    input.set(auction.tag, 32)
    view.setBigUint64(64, auction.maxPrice)
    auction.slots.forEach((slot, i) => {
      const at = HEAD + i * PER_SLOT
      view.setUint32(at + 1, slot.hostId)
      if ('opened' in slot) {
        input[at] = 1
        view.setBigUint64(at + 5, slot.opened.price)
        input.set(slot.opened.salt, at + 45 - slot.opened.salt.length)
      } else {
        input[at] = 2
        input.set(slot.unreadable, at + 45)
      }
    })
    const out = await this.run(input)
    return {
      winner: out[0] < SLOTS ? out[0] : undefined,
      price: new DataView(out.buffer).getBigUint64(1),
      proof: out.slice(9),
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
