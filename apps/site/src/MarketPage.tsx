import type { Auction, MarketHost } from '../../../packages/core/src/index.ts'
import { useNow } from './now.ts'
import { MARKET } from './config.ts'
import { isLive, useAuctions, useHosts, type Live } from './chain.ts'
import { describe, Round, shownFrom, useReplay } from './Round.tsx'
import { OnChain, Phase } from './ui.tsx'
import { ago, count, kindName, standing, xlm } from './words.ts'

export function MarketPage() {
  const auctions = useAuctions()
  const hosts = useHosts()
  return (
    <>
      <Hero auctions={auctions} />
      <Auctions auctions={auctions} />
      <Hosts hosts={hosts} />
      <How />
    </>
  )
}

function Hero({ auctions }: { auctions: Live<Auction[]> }) {
  const list = auctions.data
  const now = useNow(list?.some((a) => isLive(a)) ? 500 : 0)
  // What is going on now, or else the last one that somebody won.
  const live = list?.find((a) => isLive(a, now) && a.state === 'open')
  const last = live ?? list?.find((a) => a.winner !== undefined && a.state !== 'forfeited') ?? list?.[0]
  const replay = useReplay(live ? undefined : last)
  const shown = last && (live || !replay.shown ? shownFrom(last, now) : replay.shown)
  return (
    <section className="hero">
      <Round wide shown={shown ?? { bids: [] }} label={last ? describe(last) : 'No auctions yet'} />
      <div className="hero-text">
        <h1>Rent compute from hosts that bid in the dark</h1>
        <p>
          An agent posts a job. Hosts answer with sealed prices that nobody can open early, the operator included. The lowest wins and is paid by the second. The agent stays
          unnamed, and the losing prices stay secret.
        </p>
        <div className="actions">
          <a className="button" href="#/rent">
            Rent compute
          </a>
          <a className="button second" href="#how">
            How a round works
          </a>
        </div>
      </div>
      <div className="hero-note">
        {last ? (
          <>
            <a href={`#/auction/${last.id}`}>
              {live ? 'Live now: auction' : 'Auction'} {last.id}
            </a>
            <span>
              {kindName(last.kind)}, {count(last.bids.length, 'sealed bid')}
            </span>
            {!replay.playing && last.price !== undefined && (
              <span>
                Host {last.winner} won and is paid <b>{xlm(last.price)}</b> a second
              </span>
            )}
            {!live && replay.shown && (
              <button className="text-button" onClick={replay.again} disabled={replay.playing}>
                Play it again
              </button>
            )}
          </>
        ) : (
          <span>{!MARKET ? 'No market contract is set for this site' : auctions.failed ? 'Stellar testnet is not answering right now' : list ? 'No auctions yet' : 'Reading the market from Stellar testnet'}</span>
        )}
      </div>
    </section>
  )
}

/** Each bid of an auction as a small moon: lit if it won, struck out if it could not be opened. */
export function Bids({ of: a }: { of: Auction }) {
  return (
    <span className="bids" role="img" aria-label={count(a.bids.length, 'sealed bid')}>
      {a.bids.map((b) => (
        <Phase key={b.hostId} of={b.unreadable ? 'gone' : b.hostId === a.winner ? 'full' : 'dark'} />
      ))}
      {a.bids.length === 0 && <span className="muted">None</span>}
    </span>
  )
}

function Auctions({ auctions }: { auctions: Live<Auction[]> }) {
  const list = auctions.data
  const now = useNow(list?.some((a) => isLive(a)) ? 1000 : 30_000)
  return (
    <section id="auctions">
      <h2>Latest auctions</h2>
      <p className="lead">Read straight from the market contract {MARKET && <OnChain kind="contract" id={MARKET} />}. A dark moon is a sealed bid, the lit one won.</p>
      {list?.length ? (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Auction</th>
                <th>Work</th>
                <th>Bids</th>
                <th className="n">Agent’s top price</th>
                <th className="n">Paid a second</th>
                <th>Result</th>
                <th className="n">Opened</th>
              </tr>
            </thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id} className={isLive(a, now) ? 'live' : undefined}>
                  <td>
                    <a className="row-link" href={`#/auction/${a.id}`}>
                      {a.id}
                    </a>
                  </td>
                  <td>{kindName(a.kind)}</td>
                  <td>
                    <Bids of={a} />
                  </td>
                  <td className="n mono">{xlm(a.maxPrice)}</td>
                  <td className="n mono">{a.price === undefined ? <span className="muted">none</span> : xlm(a.price)}</td>
                  <td>{standing(a, now)}</td>
                  <td className="n muted">{ago(a.openedAt, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="empty">{auctions.failed ? 'Stellar testnet is not answering right now. This page keeps trying.' : list ? 'Nothing has been auctioned yet.' : 'Reading the market…'}</p>
      )}
    </section>
  )
}

function Hosts({ hosts }: { hosts: Live<MarketHost[]> }) {
  const list = hosts.data && [...hosts.data].sort((a, b) => b.won - a.won || a.id - b.id)
  return (
    <section id="hosts">
      <h2>Hosts</h2>
      <p className="lead">Each has a bond in the contract. One that wins and does not show up loses part of it. Their prices are not listed here, because they only reach the chain sealed.</p>
      {list?.length ? (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Host</th>
                <th>Machine</th>
                <th className="n">Won</th>
                <th className="n">Missed</th>
                <th className="n">Seconds run</th>
                <th className="n">Earned</th>
                <th className="n">Bond</th>
              </tr>
            </thead>
            <tbody>
              {list.map((h) => (
                <tr key={h.id}>
                  <td>
                    <OnChain kind="account" id={h.hostKey}>
                      Host {h.id}
                    </OnChain>
                  </td>
                  <td>{h.hardware}</td>
                  <td className="n mono">{h.won}</td>
                  <td className="n mono">{h.missed}</td>
                  <td className="n mono">{h.seconds}</td>
                  <td className="n mono">{xlm(h.earned)}</td>
                  <td className="n mono">{xlm(h.bond)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="empty">{hosts.failed ? 'The hosts could not be read right now. This page keeps trying.' : list ? 'No host is listed yet.' : 'Reading the hosts…'}</p>
      )}
    </section>
  )
}

const STEPS = [
  ['The agent asks', 'It sends a job, a top price per second and a time limit. The chain shows those limits and what kind of work it is. It does not show who is asking.'],
  ['Hosts seal their prices', 'Each host puts its price in a box with two locks and commits to it on chain. One lock opens with a public random beacon that many organisations run together, only after bidding ends. The other opens with the operator’s key.'],
  ['The beacon opens the boxes', 'Now the operator can read the prices, and still nobody else can. It works out who won.'],
  ['The contract checks the result', 'The operator has to prove, without showing the losing prices, that the lowest bid won and what the runner-up asked. A result that favours anyone is refused.'],
  ['The agent pays by the second', 'The winner is paid the runner-up’s price, so asking for more than the work costs never helps a host. If the agent stops paying, the job stops. Signed receipts match the auction on chain.'],
]

type Seen = ['dark' | 'half' | 'full', string]
const WHO: [string, Seen, Seen, Seen][] = [
  ['Who is renting', ['dark', 'Hidden'], ['dark', 'Hidden'], ['half', 'A payment channel, not the wallet behind it']],
  ['What the job is', ['half', 'Its kind, limits and a fingerprint'], ['half', 'Only the winner gets the job'], ['full', 'All of it']],
  ['Prices during bidding', ['dark', 'Hidden'], ['half', 'Only their own'], ['dark', 'Hidden, until the beacon']],
  ['The price that is paid', ['full', 'Public'], ['full', 'Public'], ['full', 'Public']],
  ['The other prices, after', ['dark', 'Never shown'], ['dark', 'Never shown'], ['full', 'All of them']],
  ['Which hosts bid, and who won', ['full', 'Public'], ['full', 'Public'], ['full', 'Public']],
]

function How() {
  return (
    <section id="how">
      <h2>How a round works</h2>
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
        <table className="who">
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
                  <td key={i}>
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
        The runner-up’s price is the one that is paid, so that one losing price does show, without its owner’s name. The wallet is hidden when the agent funds its channel through a
        private pool, as the test run does. The Rent page here skips the pool and uses a throwaway account.
      </p>
    </section>
  )
}
