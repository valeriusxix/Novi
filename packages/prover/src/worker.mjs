// Runs the prover (zk/wasm) in a thread of its own: a proof takes about a second of computing,
// and the operator has payments to answer meanwhile. Plain JavaScript, so it starts without a loader.
import { readFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'

const file = (name) => readFileSync(new URL(`../${name}`, import.meta.url))
const { exports: wasm } = new WebAssembly.Instance(new WebAssembly.Module(file('auction-prover.wasm')))

/** Copy bytes in. The prover frees them. */
function give(bytes) {
  const at = wasm.alloc(bytes.length)
  new Uint8Array(wasm.memory.buffer, at, bytes.length).set(bytes)
  return [at, bytes.length]
}

const key = wasm.load_key(...give(file('auction.pk')))
if (!key) throw new Error('auction.pk is not a proving key')

parentPort.on('message', ({ id, input, outputBytes }) => {
  try {
    const at = wasm.prove(key, ...give(input))
    if (!at) throw new Error('the prover does not take this input')
    parentPort.postMessage({ id, output: new Uint8Array(wasm.memory.buffer, at, outputBytes).slice() })
  } catch (e) {
    parentPort.postMessage({ id, error: e instanceof Error ? e.message : String(e) })
  }
})
