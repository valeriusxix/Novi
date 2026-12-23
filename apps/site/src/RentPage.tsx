import { useState } from 'react'
import { stroopsToXlm, xlmToStroops } from '../../../packages/core/src/index.ts'
import { useAuction, useLive } from './chain.ts'
import { RELAY_URL } from './config.ts'
import { useNow } from './now.ts'
import { putReceipts } from './receipts.ts'
import { DEPOSIT_XLM, JOBS, relayInfo, useRental, type Rental } from './rental.ts'
import { describe, Round, shownFrom, type Shown } from './Round.tsx'
import { OnChain } from './ui.tsx'
import { count, xlm } from './words.ts'

const BUSY = ['relay', 'account', 'channel', 'order', 'bidding', 'running', 'closing']

export function RentPage() {
  const rental = useRental()
  const info = useLive(relayInfo, () => 15_000)
  const [job, setJob] = useState('primes')
  const [price, setPrice] = useState('0.01')
  const [budget, setBudget] = useState('0.05')
  const busy = BUSY.includes(rental.stage)
  const wrong = problem(price, budget)
  const jobs = JOBS.filter((j) => j.spec.kind !== 'generate' || info.data?.generate)

  return (
    <section className="page">
      <h1>Rent compute</h1>
      <p className="lead">The hosts bid for your job in about half a minute. You need no wallet: this page makes a testnet account with play money, and forgets it when you close it.</p>
      <div className="split rent">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void rental.rent(JOBS.find((j) => j.id === job)!.spec, { maxPricePerSec: price.trim(), maxSpend: budget.trim(), maxSeconds: 60 })
          }}
        >
          <fieldset disabled={busy || rental.stage === 'closed'}>
            <legend>The job</legend>
            {jobs.map((j) => (
              <label key={j.id} className="choice">
                <input type="radio" name="job" value={j.id} checked={job === j.id} onChange={() => setJob(j.id)} />
                <span>
                  {j.label}
                  <small>{j.takes}</small>
                </span>
              </label>
            ))}
            <div className="pair">
              <Amount label="Top price a second" hint="Hosts see this, and bid below it" value={price} set={setPrice} />
              <Amount label="Budget for this job" hint="Only you see this. The job stops there" value={budget} set={setBudget} />
            </div>
          </fieldset>
          {wrong && <p className="error">{wrong}</p>}
          {!RELAY_URL ? (
            <p className="error">No operator is connected to this copy of the site, so there is nobody to open an auction. The market page still works.</p>
          ) : (
            info.failed && !busy && <p className="error">The operator’s server is not answering right now. This page keeps trying.</p>
          )}
          <button className="button" disabled={busy || !!wrong || !info.data || rental.stage === 'closed'}>
            {busy ? 'Working on it' : rental.results.length ? 'Auction another job' : 'Put it up for auction'}
          </button>
        </form>
        <Progress rental={rental} />
      </div>
    </section>
  )
}

function problem(price: string, budget: string): string | undefined {
  try {
    const [p, b] = [xlmToStroops(price), xlmToStroops(budget)]
    if (p <= 0n) return 'The top price has to be more than zero'
    if (b < p) return 'The budget has to cover at least one second at the top price'
    if (b > xlmToStroops(DEPOSIT_XLM)) return `This page puts ${DEPOSIT_XLM} XLM of play money aside, so the budget can be at most that`
  } catch {
    return 'Write the amounts in XLM, like 0.01'
  }
}

function Amount({ label, hint, value, set }: { label: string; hint: string; value: string; set: (v: string) => void }) {
  return (
    <label className="amount">
      {label}
      <span className="field">
        <input inputMode="decimal" value={value} onChange={(e) => set(e.target.value)} />
        XLM
      </span>
      <small>{hint}</small>
    </label>
  )
}

const WAITING: Partial<Record<Rental['stage'], { big: string; small: string }>> = {
  idle: { big: 'Ready', small: 'your auction shows up here' },
  relay: { big: 'Checking', small: 'that the operator is the one on chain' },
  account: { big: 'Account', small: 'made in this page, filled with play money' },
  channel: { big: 'Channel', small: 'money set aside, to pay by the second' },
  order: { big: 'Asking', small: 'the auction is being opened on chain' },
}

function Progress({ rental }: { rental: Rental & ReturnType<typeof useRental> }) {
  const { status, stage, results } = rental
  const { data: auction } = useAuction(status?.auction)
  const now = useNow(BUSY.includes(stage) ? 500 : 0)
  const starting = WAITING[stage] ?? (auction ? undefined : { big: 'Bidding', small: 'reading the auction from the chain' })
  const shown: Shown = starting ? { bids: [], middle: starting } : shownFrom(auction!, now)
  const last = results.at(-1)
  return (
    <div className="progress">
      <div className="stage">
        <Round shown={shown} label={auction ? describe(auction) : 'Your auction'} />
      </div>
      {rental.error && <p className="error">{sentence(rental.error)}</p>}
      {status && auction && (
        <p className="now">
          {stage === 'bidding' && <>{count(auction.bids.length, 'sealed bid')} so far. Nobody can read them yet, not even the operator.</>}
          {stage === 'running' && (
            <>
              Host {status.hostId} won at <b>{xlm(status.pricePerSec!)}</b> a second. This page checked that on chain, and has paid for {count(status.paidSeconds, 'second')}.
            </>
          )}
        </p>
      )}
      {last && stage !== 'bidding' && stage !== 'running' && stage !== 'order' && (
        <div className="result">
          <h3>{last.state === 'done' ? 'Done' : last.state === 'stopped' ? 'Stopped at your budget' : 'The host could not run it'}</h3>
          <p>
            {count(last.seconds, 'second')} on host {last.hostId}, {last.spentXlm} XLM paid. <a href={`#/auction/${last.auction}`}>Auction {last.auction}</a>
          </p>
          {last.output !== undefined && <pre className="mono">{typeof last.output === 'string' ? last.output : JSON.stringify(last.output, null, 2)}</pre>}
        </div>
      )}
      {results.length > 0 && !rental.closed && (
        <div className="after">
          <p>
            Closing pays the operator what the jobs cost, gives your account the rest of its {DEPOSIT_XLM} XLM, and puts a fingerprint of your {count(results.length, 'receipt')} on chain.
          </p>
          <button className="button second" onClick={() => void rental.close()} disabled={BUSY.includes(stage)}>
            {stage === 'closing' ? 'Closing, this takes two transactions' : 'Close and check the receipts'}
          </button>
        </div>
      )}
      {rental.closed && (
        <div className="result">
          <h3>{rental.audit ? (rental.audit.ok ? 'Every receipt matches the chain' : 'Something does not match') : 'Checking the receipts'}</h3>
          <p>
            {count(rental.closed.count, 'receipt')}, {stroopsToXlm(BigInt(rental.closed.total))} XLM in all. {rental.closed.closeTx && <OnChain kind="tx" id={rental.closed.closeTx}>Closing transaction</OnChain>}
          </p>
          {rental.audit?.problems.map((p) => (
            <p key={p} className="error">
              {sentence(p)}
            </p>
          ))}
          <a className="button second" href="#/receipts" onClick={() => putReceipts(rental.channel!, rental.receipts())}>
            See the receipts
          </a>
        </div>
      )}
    </div>
  )
}

const sentence = (s: string) => {
  const t = s.charAt(0).toUpperCase() + s.slice(1)
  return /[.!?]$/.test(t) ? t : `${t}.`
}
