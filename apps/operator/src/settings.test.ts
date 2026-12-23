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
