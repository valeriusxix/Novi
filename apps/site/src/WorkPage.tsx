import { useState } from 'react'
import type { MarketHost } from '@market/core'
import { me, useAct } from './account.ts'
import { useConfig, useJobs, useLive } from './chain.ts'
import { useNow } from './now.ts'
import { YourBids } from './Yours.tsx'
import { Fact, Facts, Field, OnChain, Rating } from './ui.tsx'
import { count, day, sentence, span, xlm } from './words.ts'

/** You as a host. Undefined while it is not known, null if you have not joined. */
export const useMyHost = () => useLive<MarketHost | null>(async () => (await me.hostIfAny()?.me()) ?? null, () => 8000, me.address('host') ?? '')

export function WorkPage() {
  const { data: host, again } = useMyHost()
  const { data: jobs } = useJobs()
  const now = useNow(1000)
  const mine = me.address('client')
  const open = jobs?.filter((j) => j.state === 'open' && now < j.terms.closesAt && j.client !== mine) ?? []
  return (
    <section className="page">
      <h1>Bid for work</h1>
      <p className="lead">Look for a job you can do, name a price and a time, and nobody sees your bid until bidding is over. An agent does the same through the MCP server or the SDK.</p>
      {host === undefined ? <p className="empty">Looking you up…</p> : host ? <Profile host={host} again={again} /> : <Join done={again} />}
      <h2>Jobs that take bids</h2>
      {open.length ? (
        <div className="scroll">
          <table className="cards">
            <thead>
              <tr>
                <th>Job</th>
                <th>What it says</th>
                <th className="n">Bidding ends in</th>
                <th className="n">Time for the work</th>
                <th className="n">Your deposit</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {open.map((j) => (
                <tr key={j.id}>
                  <td className="mono" data-name="Job">{j.id}</td>
                  <td className="say">{j.terms.summary}</td>
                  <td className="n" data-name="Bidding ends in">{span(j.terms.closesAt - now)}</td>
                  <td className="n" data-name="Time for the work">up to {span(j.terms.maxTime)}</td>
                  <td className="n mono" data-name="Your deposit">{xlm(j.deposit)}</td>
                  <td className="n">
                    <a href={`#/job/${j.id}`}>{me.bid(j.id) ? 'See your bid' : 'Bid'}</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="empty">{jobs ? 'No job is taking bids right now. This list renews itself.' : 'Reading the market…'}</p>
      )}
      <YourBids />
    </section>
  )
}

/** Joining, on this page and where somebody bids for the first time. */
export function Join({ done }: { done: () => void }) {
  const [name, setName] = useState('')
  const [hardware, setHardware] = useState('')
  const { busy, error, act } = useAct()
  const { data: config } = useConfig()
  return (
    <form
      className="join"
      onSubmit={(e) => {
        e.preventDefault()
        void act('join', async () => (await me.host()).register(name.trim(), hardware.trim())).then((ok) => ok && done())
      }}
    >
      <fieldset disabled={busy !== undefined} className="pair">
        <Field label="Your name as a host" hint="For all to see, so not your real one if you would rather not">
          <input maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="What you work with" hint="A laptop, a GPU, a language model, your own head">
          <input maxLength={60} value={hardware} onChange={(e) => setHardware(e.target.value)} />
        </Field>
      </fieldset>
      <p className="fine">Joining takes a bond{config && ` of ${xlm(config.hostBond)}`}. It comes back after your first three good jobs, so that a bad record cannot be left behind for free.</p>
      {error && <p className="error">{sentence(error)}</p>}
      <button className="button" disabled={busy !== undefined || !name.trim() || !hardware.trim()}>
        {busy ? 'Joining' : 'Join as a host'}
      </button>
    </form>
  )
}

function Profile({ host: h, again }: { host: MarketHost; again: () => void }) {
  const { busy, error, act } = useAct()
  const out = h.suspendedUntil > Date.now() / 1000
  return (
    <div className="profile">
      <Facts>
        <Fact name="You are">
          {h.name}, host {h.id} <OnChain kind="account" id={h.account} />
        </Fact>
        <Fact name="Rating">
          <Rating of={h.rating} />
        </Fact>
        <Fact name="Record">
          {count(h.done, 'job')} done, {h.missed} missed, {h.handedBack} handed back{h.strikes > 0 && `, ${count(h.strikes, 'strike')} out of three`}
        </Fact>
        <Fact name="In the market">
          {xlm(h.balance)} free, {xlm(h.locked)} locked as deposits{h.bond > 0n && `, ${xlm(h.bond)} as a bond until you have three good jobs`}
          {h.balance > 0n && (
            <button className="text-button" disabled={busy !== undefined} onClick={() => void act('out', () => me.hostIfAny()!.withdraw(h.balance)).then(again)}>
              {busy ? 'Taking it out' : 'Take it out'}
            </button>
          )}
        </Fact>
        <Fact name="Earned">{xlm(h.earned)}</Fact>
      </Facts>
      {out && <p className="error">Three jobs let down: you cannot bid until {day(h.suspendedUntil)}.</p>}
      {error && <p className="error">{sentence(error)}</p>}
    </div>
  )
}
