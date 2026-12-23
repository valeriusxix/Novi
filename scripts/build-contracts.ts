/**
 * Builds the contracts. The relay only takes channels that run code with a hash
 * it knows, so with --check this fails if the channel's hash is not the one in
 * packages/core/src/network.ts.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHANNEL_WASM } from '../packages/core/src/index.ts'
import { ROOT } from './lib/processes.ts'
import { buildWasm, sha256Hex } from './lib/wasm.ts'

const contracts = join(ROOT, 'contracts')
buildWasm(contracts, 'wasm32v1-none')
const hash = (name: string) => sha256Hex(readFileSync(join(contracts, 'target', 'wasm32v1-none', 'release', `${name}.wasm`)))
console.log(`market  ${hash('market')}\nchannel ${hash('channel')}`)
if (hash('channel') !== CHANNEL_WASM) {
  console.log(`packages/core/src/network.ts has another channel hash. Set CHANNEL_WASM there to ${hash('channel')}`)
  if (process.argv.includes('--check')) process.exit(1)
}
