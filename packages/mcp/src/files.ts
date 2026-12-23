import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** What is in a file that this server wrote, or undefined if there is none yet. Half a file is an error, never a fresh start. */
export function readOwn<T>(file: string): T | undefined {
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : undefined
}

/** Replace it in one step, for its owner's eyes only. */
export function writeOwn(file: string, data: unknown): void {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  writeFileSync(`${file}.new`, JSON.stringify(data), { mode: 0o600, flush: true })
  renameSync(`${file}.new`, file)
}
