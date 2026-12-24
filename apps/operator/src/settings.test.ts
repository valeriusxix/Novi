import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Keypair } from '@stellar/stellar-sdk'
import { expect, it } from 'vitest'
import { settingsOf, type State } from '../../../scripts/lib/state.ts'

it('each program of a market gets its own keys, and nobody has the admin’s', () => {
  const roles = ['admin', 'operator', 'operatorSeal', 'sponsor', 'judge', 'judgeSeal', 'client'] as const
  const keys = Object.fromEntries(roles.map((r) => [r, Keypair.random().secret()])) as Record<(typeof roles)[number], string>
  const host = { name: 'A', hardware: 'B', price: '1', pace: 1, key: Keypair.random().secret(), id: 0 }
  const settings = settingsOf({ keys, hosts: [host], market: { id: 'C', wasm: '' }, txs: [] } satisfies State)
  const holds = (program: keyof typeof settings) => roles.filter((r) => JSON.stringify(settings[program]).includes(keys[r]))
  expect(holds('operator')).toEqual(['operator', 'operatorSeal', 'sponsor'])
  expect(holds('judge')).toEqual(['judge', 'judgeSeal'])
  expect(holds('hosts')).toEqual([])
  expect(settings.hosts.MARKET_HOSTS).toContain(host.key)
})

it('the servers are built with what is in the lockfile, or not at all', () => {
  const { build } = JSON.parse(readFileSync(new URL('../../../railway.json', import.meta.url), 'utf8')) as { build: { buildCommand: string } }
  const dir = mkdtempSync(join(tmpdir(), 'market-build-'))
  const write = (file: string, data: unknown) => writeFileSync(join(dir, file), JSON.stringify(data))
  /** Build a small project that asks for `dependencies`, with a lockfile that has `locked`. */
  const builds = (dependencies: Record<string, string>, locked: Record<string, string>) => {
    write('package.json', { name: 'small', version: '1.0.0', dependencies })
    const links = Object.fromEntries(Object.keys(locked).flatMap((d) => [[d, { version: '1.0.0' }], [`node_modules/${d}`, { resolved: d, link: true }]]))
    write('package-lock.json', { name: 'small', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'small', version: '1.0.0', dependencies: locked }, ...links } })
    return spawnSync('sh', ['-c', build.buildCommand], { cwd: dir, env: { ...process.env, npm_config_offline: 'true' } }).status === 0
  }
  try {
    for (const d of ['one', 'two']) {
      mkdirSync(join(dir, d))
      write(`${d}/package.json`, { name: d, version: '1.0.0' })
    }
    expect(builds({ one: 'file:one' }, { one: 'file:one' })).toBe(true)
    expect(builds({ one: 'file:one', two: 'file:two' }, { one: 'file:one' })).toBe(false)
  } finally {
    rmSync(dir, { recursive: true })
  }
}, 60_000)
