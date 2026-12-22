/**
 * Builds the contracts so that the same code gives the same wasm on every
 * machine, and so the same hash: the relay and the dashboard only take
 * channels that run code with a hash they know.
 *
 * rust-toolchain.toml fixes the compiler and Cargo.lock the crates. What is
 * left is where they are on this machine: rustc writes the paths of source
 * files into the wasm (as the places a panic can come from), so those are
 * replaced here.
 *
 * With --check it fails if the channel's hash is not the one in the dashboard's config.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG } from '../apps/dashboard/src/config.ts'

const contracts = fileURLToPath(new URL('../contracts', import.meta.url))
const rustc = (...args: string[]) => execFileSync('rustc', args, { cwd: contracts, encoding: 'utf8' })
const commit = rustc('-vV').match(/^commit-hash: (\w+)$/m)?.[1]
const flags = [
  `--remap-path-prefix=${join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'registry', 'src')}=/cargo`,
  // The standard library's own sources, for whoever has the rust-src component.
  `--remap-path-prefix=${join(rustc('--print', 'sysroot').trim(), 'lib', 'rustlib', 'src', 'rust')}=/rustc/${commit}`,
]
const { status } = spawnSync('cargo', ['build', '--locked', '--target', 'wasm32v1-none', '--release'], {
  cwd: contracts,
  stdio: 'inherit',
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
})
if (status !== 0) process.exit(status ?? 1)

const hash = (name: string) => createHash('sha256').update(readFileSync(join(contracts, 'target', 'wasm32v1-none', 'release', `${name}.wasm`))).digest('hex')
console.log(`registry ${hash('host_registry')}\nchannel  ${hash('channel')}`)
if (hash('channel') !== CONFIG.channelWasm) {
  console.log(`The dashboard knows another channel hash. Set channelWasm in apps/dashboard/src/config.ts to ${hash('channel')}`)
  if (process.argv.includes('--check')) process.exit(1)
}
