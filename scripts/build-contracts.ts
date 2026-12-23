/** Builds the market contract, and prints the hash of its code. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './lib/processes.ts'
import { buildWasm, sha256Hex } from './lib/wasm.ts'

const contracts = join(ROOT, 'contracts')
buildWasm(contracts, 'wasm32v1-none')
console.log(`market ${sha256Hex(readFileSync(join(contracts, 'target', 'wasm32v1-none', 'release', 'market.wasm')))}`)
