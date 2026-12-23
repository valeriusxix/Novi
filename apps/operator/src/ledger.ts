import { stroopsToXlm, TESTNET } from '@market/core'

/** What the network knows about the operator's own accounts. It keeps nothing itself, so after a restart this is where it looks. */

/** Records in a page, which is the most that Horizon gives. An account sends one transaction in a ledger, so a day has room for 86 pages. */
const PAGE = 200
const MOST_PAGES = 100

const midnight = (now: number) => Math.floor(now / 86_400_000) * 86_400_000

/** What these accounts have paid in network fees since midnight (UTC), in stroops. Throws if that cannot be found out for all of them. */
export async function feesToday(accounts: string[], fetchImpl: typeof fetch = (...a) => fetch(...a)): Promise<number> {
  const since = midnight(Date.now())
  const each = accounts.map(async (account) => {
    let fees = 0
    let cursor = ''
    for (let page = 0; page < MOST_PAGES; page++) {
      const res = await fetchImpl(`${TESTNET.horizonUrl}/accounts/${account}/transactions?order=desc&include_failed=true&limit=${PAGE}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, { signal: AbortSignal.timeout(20_000) })
      if (res.status === 404) return fees // there is no such account yet, so it has paid for nothing
      if (!res.ok) throw new Error(`the history of the accounts that pay fees cannot be read (${res.status})`)
      const { _embedded } = (await res.json()) as { _embedded: { records: { created_at: string; fee_account: string; fee_charged: string; paging_token: string }[] } }
      for (const tx of _embedded.records) {
        if (Date.parse(tx.created_at) < since) return fees
        const fee = Number(tx.fee_charged)
        if (!Number.isSafeInteger(fee) || fee < 0) throw new Error('the history of the accounts that pay fees makes no sense')
        if (tx.fee_account === account) fees += fee
      }
      if (_embedded.records.length < PAGE) return fees
      cursor = _embedded.records.at(-1)!.paging_token
    }
    throw new Error('the history of the accounts that pay fees has no end')
  })
  return (await Promise.all(each)).reduce((a, b) => a + b, 0)
}

export interface Purse {
  /** What it is for, in words. */
  name: string
  address: string
  /** Say so when there is less than this, in stroops. */
  least: bigint
}

/** Which accounts are running out of money, in words for the log. An operator that cannot pay for a transaction awards no more jobs. */
export async function runningOut(server: { getAccountEntry: (address: string) => Promise<unknown> }, purses: Purse[]): Promise<string[]> {
  const each = purses.map(async ({ name, address, least }) => {
    try {
      const balance = BigInt(String(((await server.getAccountEntry(address)) as { balance: unknown }).balance))
      return balance < least ? `${name} (${address}) has only ${stroopsToXlm(balance)} XLM left. Send it some` : undefined
    } catch (e) {
      return `could not see how much ${name} (${address}) has left: ${e instanceof Error ? e.message : e}`
    }
  })
  return (await Promise.all(each)).filter((w) => w !== undefined)
}
