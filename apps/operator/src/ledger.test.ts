import { Keypair } from '@stellar/stellar-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TESTNET, xlmToStroops } from '@market/core'
import { feesToday, runningOut } from './ledger.ts'

const [a, b, client] = [0, 1, 2].map(() => Keypair.random().publicKey())
const noon = Date.UTC(2027, 0, 1, 12)
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: noon }))
afterEach(() => void vi.useRealTimers())

interface Tx {
  created_at: string
  fee_account: string
  fee_charged: string
  paging_token: string
}
const tx = (secondsAgo: number, fee_account: string, fee: number | string, i = 0): Tx => ({ created_at: new Date(noon - secondsAgo * 1000).toISOString(), fee_account, fee_charged: String(fee), paging_token: `t${i}` })

/** A Horizon with these transactions, newest first. */
function horizon(of: Record<string, Tx[]>) {
  const asked: URL[] = []
  const fetchImpl = async (at: string | URL | Request) => {
    const url = new URL(String(at))
    asked.push(url)
    const list = of[url.pathname.split('/')[2]]
    if (!list) return new Response('{}', { status: 404 })
    const from = list.findIndex((t) => t.paging_token === url.searchParams.get('cursor')) + 1
    return Response.json({ _embedded: { records: list.slice(from, from + Number(url.searchParams.get('limit'))) } })
  }
  return { asked, fetchImpl: fetchImpl as typeof fetch }
}

describe('what was spent on fees today', () => {
  it('is what these accounts paid since midnight, also for what failed, and nothing that others paid', async () => {
    const { asked, fetchImpl } = horizon({ [a]: [tx(60, a, 500), tx(90, client, 9000), tx(120, a, 70), tx(13 * 3600, a, 100_000)] })
    expect(await feesToday([a, b], fetchImpl)).toBe(570)
    expect(asked[0].origin).toBe(new URL(TESTNET.horizonUrl).origin)
    expect(asked[0].searchParams.get('include_failed')).toBe('true')
  })

  it('goes through all pages of a busy day', async () => {
    const many = Array.from({ length: 450 }, (_, i) => tx(i, a, 10, i))
    const { asked, fetchImpl } = horizon({ [a]: many })
    expect(await feesToday([a], fetchImpl)).toBe(4500)
    expect(asked).toHaveLength(3)
  })

  it('is not guessed when it cannot be found out', async () => {
    const down = (async () => new Response('', { status: 503 })) as typeof fetch
    await expect(feesToday([a], down)).rejects.toThrow('cannot be read (503)')
    await expect(feesToday([a], horizon({ [a]: [tx(1, a, 'NaN')] }).fetchImpl)).rejects.toThrow('makes no sense')
  })
})

it('says which accounts are running out of money', async () => {
  const balances: Record<string, bigint> = { [a]: xlmToStroops('49.5'), [b]: xlmToStroops('50') }
  const server = { getAccountEntry: async (id: string) => (id in balances ? { balance: balances[id] } : Promise.reject(new Error('no answer'))) }
  const said = await runningOut(server, [a, b, client].map((address) => ({ name: 'an account', address, least: xlmToStroops('50') })))
  expect(said).toEqual([expect.stringContaining(`${a}) has only 49.5 XLM left`), expect.stringContaining(`${client}) has left: no answer`)])
})
