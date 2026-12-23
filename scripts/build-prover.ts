/**
 * Builds the prover (zk/wasm) into packages/prover, where it is kept in the
 * repository so that running an operator needs no Rust. With --check it changes
 * nothing, and fails if the file there is not what this code builds to.
 */
import { copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './lib/processes.ts'
import { buildWasm, sha256Hex } from './lib/wasm.ts'

const folder = join(ROOT, 'zk', 'wasm')
buildWasm(folder, 'wasm32-unknown-unknown')
const built = join(folder, 'target', 'wasm32-unknown-unknown', 'release', 'auction_prover.wasm')
const kept = join(ROOT, 'packages', 'prover', 'auction-prover.wasm')
const [now, before] = [built, kept].map((f) => sha256Hex(readFileSync(f)))
console.log(`prover ${now}`)
if (now !== before && process.argv.includes('--check')) {
  console.log(`packages/prover/auction-prover.wasm is ${before}. Run npm run build:prover and commit it.`)
  process.exit(1)
}
if (now !== before) copyFileSync(built, kept)
