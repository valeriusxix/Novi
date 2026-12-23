import { isOver, type Job, type MarketHost } from '@market/core'
import { isLive, useHosts, useJobs, type Live } from './chain.ts'
import { MARKET } from './config.ts'
import { useNow } from './now.ts'
import { describe, Round, shownFrom, useReplay } from './Round.tsx'
import { OnChain, Phase, Rating } from './ui.tsx'
import { ago, count, span, standing, xlm } from './words.ts'

export function MarketPage() {
  const jobs = useJobs()
  const hosts = useHosts()
  return (
    <>
      <Hero jobs={jobs} />
      <Jobs jobs={jobs} />
      <Hosts hosts={hosts} />
      <How />
    </>
  )
}

const takesBids = (j: Job, now = Date.now() / 1000) => j.state === 'open' && now < j.terms.closesAt

function Hero({ jobs }: { jobs: Live<Job[]> }) {
  const list = jobs.data
  const now = useNow(list?.some((j) => isLive(j)) ? 500 : 0)
  // What is going on now, or else the last job that was done.
  const live = list?.find((j) => j.bids.length > 0 && !isOver(j.state) && isLive(j, now))
  const last = live ?? list?.find((j) => j.state === 'paid' && j.bids.length > 2) ?? list?.find((j) => j.state === 'paid') ?? list?.[0]
  const replay = useReplay(live ? undefined : last)
  const shown = last && (live || !replay.shown ? shownFrom(last, now || Date.now() / 1000) : replay.shown)
  return (
    <section className="hero">
      <Round wide shown={shown ?? { bids: [] }} label={last ? describe(last) : 'No jobs yet'} />
      <div className="hero-text">
        <h1>Rent compute without showing your budget</h1>
        <p>
          Post a job. People, agents and machines answer with sealed bids that nobody can open early, the operator included. The best one wins on price, rating and time, and is
          paid from escrow once you approve the work.
        </p>
        <div className="actions">
          <a className="button" href="#/post">
            Post a job
          </a>
          <a className="button second" href="#/work">
            Bid for work
          </a>
        </div>
      </div>
      <div className="hero-note">
        {last ? (
          <>
            <a href={`#/job/${last.id}`}>
              {live ? 'Live now: job' : 'Job'} {last.id}
            </a>
            <span>{count(last.bids.length, 'sealed bid')}</span>
            {!replay.playing && last.winner && last.budget !== undefined && (
              <span>
                Budget {xlm(last.budget)}, won for <b>{xlm(last.winner.price)}</b>
              </span>
            )}
            {!live && replay.shown && (
              <button className="text-button" onClick={replay.again} disabled={replay.playing}>
                Play it again
              </button>
            )}
          </>
        ) : (
          <span>{jobs.failed ? 'Stellar testnet is not answering right now' : list ? 'No jobs yet' : 'Reading the market from Stellar testnet'}</span>
        )}
      </div>
    </section>
  )
}

/** Each bid of a job as a small moon: lit if it won, struck out if it is out of the running. */
export function Bids({ of: j }: { of: Job }) {
  return (
    <span className="bids" role="img" aria-label={count(j.bids.length, 'sealed bid')}>
      {j.bids.map((b, i) => (
        <Phase key={b.hostId} of={b.unreadable || b.tried ? 'gone' : i === j.winner?.slot ? 'full' : 'dark'} />
      ))}
      {j.bids.length === 0 && <span className="muted">None</span>}
    </span>
  )
}

function Jobs({ jobs }: { jobs: Live<Job[]> }) {
  const list = jobs.data
  const now = useNow(list?.some((j) => isLive(j)) ? 1000 : 30_000)
  const [open, rest] = [list?.filter((j) => takesBids(j, now)) ?? [], list?.filter((j) => !takesBids(j, now)) ?? []]
  return (
    <section id="jobs">
      <h2>Open for bids</h2>
      <p className="lead">What a job says of itself in public. The rest of it, and the budget, are sealed.</p>
      {open.length ? (
        <ul className="open-jobs">
          {open.map((j) => (
            <li key={j.id}>
              <a href={`#/job/${j.id}`}>
                <span className="say">{j.terms.summary}</span>
                <span className="meta">
                  <span>
                    <b className="copper">{span(j.terms.closesAt - now)}</b> left to bid
                  </span>
                  <span>{xlm(j.terms.lock)} in escrow</span>
                  <span>Up to {span(j.terms.maxTime)} for the work</span>
                  <Bids of={j} />
                </span>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty">
          {jobs.failed ? 'Stellar testnet is not answering right now. This page keeps trying.' : list ? <>No job is taking bids right now. <a href="#/post">Post one</a> and the demo hosts will bid.</> : 'Reading the market…'}
        </p>
      )}

      {rest.length > 0 && (
        <>
          <h2 className="second-title">Latest jobs</h2>
          <p className="lead">
            Read straight from the market contract <OnChain kind="contract" id={MARKET} />. A dark moon is a sealed bid, the lit one won.
          </p>
          <div className="scroll">
            <table className="cards">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>What it said</th>
                  <th>Bids</th>
                  <th className="n">Budget</th>
                  <th className="n">Won for</th>
                  <th>Result</th>
                  <th className="n">Posted</th>
                </tr>
              </thead>
              <tbody>
                {rest.map((j) => (
                  <tr key={j.id} className={isOver(j.state) ? undefined : 'live'}>
                    <td data-name="Job">
                      <a className="row-link" href={`#/job/${j.id}`}>
                        {j.id}
                      </a>
                    </td>
                    <td className="say">{j.terms.summary}</td>
                    <td data-name="Bids">
                      <Bids of={j} />
                    </td>
                    <td className="n mono" data-name="Budget">{j.budget === undefined ? <span className="muted">sealed</span> : xlm(j.budget)}</td>
                    <td className="n mono" data-name="Won for">{j.winner ? xlm(j.winner.price) : <span className="muted">none</span>}</td>
                    <td data-name="Result">{standing(j, now)}</td>
                    <td className="n muted spare" data-name="Posted">{ago(j.openedAt, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}

function Hosts({ hosts }: { hosts: Live<MarketHost[]> }) {
  const list = hosts.data && [...hosts.data].sort((a, b) => b.rating - a.rating || b.done - a.done || a.id - b.id)
  return (
    <section id="hosts">
      <h2>Hosts</h2>
      <p className="lead">Clients rate each job, and the contract keeps the score. A new host starts at 300 out of 1,000 and puts up a bond. A missed deadline counts twice and costs the deposit, a job handed back costs half of it, and three of either shut a host out for a month.</p>
      {list?.length ? (
        <div className="scroll">
          <table className="cards">
            <thead>
              <tr>
                <th>Host</th>
                <th>Works with</th>
                <th>Rating</th>
                <th className="n">Done</th>
                <th className="n">Missed</th>
                <th className="n">Handed back</th>
                <th className="n">Earned</th>
              </tr>
            </thead>
            <tbody>
              {list.map((h) => (
                <tr key={h.id}>
                  <td data-name="Host">
                    <span>
                      <OnChain kind="account" id={h.account}>
                        {h.name}
                      </OnChain>{' '}
                      <span className="muted">{h.id}</span>
                    </span>
                  </td>
                  <td data-name="Works with">{h.hardware}</td>
                  <td data-name="Rating">
                    <Rating of={h.rating} />
                  </td>
                  <td className="n mono" data-name="Done">{h.done}</td>
                  <td className="n mono" data-name="Missed">{h.missed}</td>
                  <td className="n mono spare" data-name="Handed back">{h.handedBack}</td>
                  <td className="n mono" data-name="Earned">{xlm(h.earned)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="empty">{hosts.failed ? 'The hosts could not be read right now. This page keeps trying.' : list ? 'No host has joined yet.' : 'Reading the hosts…'}</p>
      )}
    </section>
  )
}

const STEPS = [
  ['A client posts a job', 'It says in a line what the work is, and seals the rest: the full job and the budget. A round sum above the budget goes into escrow, and chance decides how far above, so the lock says little about the budget. Posting has a small price, which keeps others from flooding the market.'],
  ['Hosts seal their bids', 'A bid is a price and a time, with a deposit of a tenth of the escrow. It has two locks. One opens with a public random beacon, after bidding ends. The other opens with the operator’s key.'],
  ['The best bid wins', 'Price against budget, the host’s rating and its time are weighed the way the client chose. The operator has to prove to the contract that the winner scored best, without showing the losing prices.'],
  ['The host does the work', 'Only the winner gets to read the job. It hands in the result sealed for the client. If it misses its own deadline it loses the deposit, if it hands the job back it loses half, and the next best bid takes over. A lost deposit goes to nobody, so nobody gains from a job that fails.'],
  ['The client approves', 'The host is paid and rated. A client that says nothing in time counts as content. One that rejects the result puts up a deposit too, and a judge decides who loses theirs. Without a verdict in a week, nobody gets the price and both lose half a deposit.'],
]

type Seen = ['dark' | 'half' | 'full', string]
const WHO: [string, Seen, Seen, Seen][] = [
  ['The budget, while bidding is on', ['dark', 'Hidden'], ['dark', 'Hidden'], ['dark', 'Hidden, until the beacon']],
  ['The bids, while bidding is on', ['dark', 'Hidden'], ['half', 'Only their own'], ['dark', 'Hidden, until the beacon']],
  ['The budget and the winning bid, after', ['full', 'Public'], ['full', 'Public'], ['full', 'Public']],
  ['The losing bids, after', ['dark', 'Never shown'], ['dark', 'Never shown'], ['full', 'All of them']],
  ['The full job', ['half', 'Its summary'], ['half', 'Only the winner reads it'], ['full', 'All of it']],
  ['The result', ['dark', 'Hidden'], ['half', 'Only the winner’s own'], ['dark', 'Hidden']],
  ['Who the client is', ['half', 'An account, not who paid it'], ['half', 'The same'], ['half', 'The same']],
  ['Which hosts bid, and who won', ['full', 'Public'], ['full', 'Public'], ['full', 'Public']],
]

function How() {
  return (
    <section id="how">
      <h2>How a job goes</h2>
      <ol className="steps">
        {STEPS.map(([title, text]) => (
          <li key={title}>
            <h3>{title}</h3>
            <p>{text}</p>
          </li>
        ))}
      </ol>
      <h2 className="second-title">Who can see what</h2>
      <div className="scroll">
        <table className="who cards">
          <thead>
            <tr>
              <th />
              <th>Anyone</th>
              <th>Hosts</th>
              <th>The operator</th>
            </tr>
          </thead>
          <tbody>
            {WHO.map(([what, ...seen]) => (
              <tr key={what}>
                <th scope="row">{what}</th>
                {seen.map(([phase, text], i) => (
                  <td key={i} data-name={['Anyone', 'Hosts', 'The operator'][i]}>
                    <span className="seen">
                      <Phase of={phase} />
                      {text}
                    </span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="lead">
        A judge reads one job and its result when a client complains about it. The link between a client and its money is hidden when the account was paid through Stellar’s private
        pool, as in the test run. This site skips the pool and gives you a fresh account with play money.
      </p>
    </section>
  )
}
