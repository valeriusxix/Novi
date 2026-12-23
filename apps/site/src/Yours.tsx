import type { Job } from '@market/core'
import { me } from './account.ts'
import { market, useJobs, useLive } from './chain.ts'
import { useNow } from './now.ts'
import { standing, xlm } from './words.ts'

/** Jobs by number, newest first. One that cannot be read any more is left out. */
const readAll = async (ids: number[]) => (await Promise.all(ids.sort((a, b) => b - a).slice(0, 12).map((id) => market.job(id).catch(() => undefined)))).filter((j): j is Job => j !== undefined)

export function YourJobs() {
  const { data: latest } = useJobs()
  // Also one that this browser has no note of, because it never heard that the posting had worked.
  const ids = () => [...new Set([...me.jobs(), ...(latest ?? []).filter((j) => j.client === me.address('client')).map((j) => j.id)])]
  const { data } = useLive(() => readAll(ids()), () => 6000, ids().length)
  if (!data?.length) return null
  return (
    <List
      title="Your jobs"
      jobs={data}
      mine={(j) => {
        const budget = me.job(j.id)?.budget ?? j.budget
        return budget === undefined ? 'Budget sealed' : `Budget ${xlm(budget)}`
      }}
    />
  )
}

export function YourBids() {
  const ids = me.bids()
  const { data } = useLive(() => readAll(me.bids()), () => 6000, ids.length)
  if (!data?.length) return null
  return <List title="Your bids" jobs={data} mine={(j) => `You asked ${xlm(me.bid(j.id)!.price)}`} />
}

function List({ title, jobs, mine }: { title: string; jobs: Job[]; mine: (j: Job) => string }) {
  const now = useNow(1000)
  return (
    <>
      <h2>{title}</h2>
      <div className="scroll">
        <table>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id}>
                <td>
                  <a className="row-link" href={`#/job/${j.id}`}>
                    {j.id}
                  </a>
                </td>
                <td className="say">{j.terms.summary}</td>
                <td className="n mono">{mine(j)}</td>
                <td className="n">{standing(j, now)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
