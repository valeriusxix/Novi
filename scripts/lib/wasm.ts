import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Build a cargo project to wasm so that the same code gives the same file on
 * every machine. rust-toolchain.toml fixes the compiler and Cargo.lock the
 * crates. What is left is where they are on this machine: rustc writes the paths
 * of source files into the wasm (as the places a panic can come from), so those
 * are replaced here.
 */
export function buildWasm(folder: string, target: string): void {
  const rustc = (...args: string[]) => execFileSync('rustc', args, { cwd: folder, encoding: 'utf8' })
  const commit = rustc('-vV').match(/^commit-hash: (\w+)$/m)?.[1]
  const flags = [
    `--remap-path-prefix=${join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'registry', 'src')}=/cargo`,
    // The standard library's own sources, for whoever has the rust-src component.
    `--remap-path-prefix=${join(rustc('--print', 'sysroot').trim(), 'lib', 'rustlib', 'src', 'rust')}=/rustc/${commit}`,
  ]
  const { status } = spawnSync('cargo', ['build', '--locked', '--target', target, '--release'], {
    cwd: folder,
    stdio: 'inherit',
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
  })
  if (status !== 0) process.exit(status ?? 1)
}

export const sha256Hex = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
