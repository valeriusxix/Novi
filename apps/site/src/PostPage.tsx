import { useState } from 'react'
import { summarize, workProblem, xlmToStroops, type MarketConfig, type Weights, type Work } from '@market/core'
import { lockFor, type Posting } from '@market/sdk'
import { me, post, useAct } from './account.ts'
import { useConfig } from './chain.ts'
import { OPERATOR_URL } from './config.ts'
import { YourJobs } from './Yours.tsx'
import { Choice, Field, Phase } from './ui.tsx'
import { sentence, span, xlm } from './words.ts'

type Preset = 'custom' | 'primes' | 'hash'
const READY: Record<Exclude<Preset, 'custom'>, Work> = {
  primes: { kind: 'primes', n: 200_000_000 },
  hash: { kind: 'hash', input: 'full moon', rounds: 5_000_000 },
}
const WEIGHTS: [string, string, Weights][] = [
  ['even', 'A bit of each', { price: 50, rating: 30, time: 20 }],
  ['price', 'The lowest price', { price: 80, rating: 10, time: 10 }],
  ['rating', 'A good record', { price: 20, rating: 70, time: 10 }],
  ['time', 'The fastest', { price: 20, rating: 10, time: 70 }],
]
const WINDOWS: [number, string][] = [
  [60, '1 min'],
  [900, '15 min'],
  [3600, '1 hour'],
  [6 * 3600, '6 hours'],
  [86_400, '24 hours'],
]
const TIMES: [number, string][] = [
  [600, '10 min'],
  [3600, '1 hour'],
  [86_400, '1 day'],
  [7 * 86_400, '1 week'],
]

/** Hosts who may bid. A new one has a rating of 300, and it takes good jobs to get past 500. */
const HOSTS: [number, string][] = [
  [0, 'Everyone'],
  [500, 'Only with a good record'],
]
/** The most this page locks for a job. The account it makes has 10,000. */
const MOST = xlmToStroops('2000')

/** Whether this page takes the larger of two locks, so that the lock says less about the budget. Thrown once for each visit. */
const LARGER = crypto.getRandomValues(new Uint8Array(1))[0] > 127

export function PostPage() {
  const [preset, setPreset] = useState<Preset>('primes')
  const [text, setText] = useState('')
  const [summary, setSummary] = useState('')
  const [budget, setBudget] = useState('4')
  const [window, setWindow] = useState(60)
  const [maxTime, setMaxTime] = useState(600)
  const [care, setCare] = useState('even')
  const [minRating, setMinRating] = useState(0)
  const { busy, error, act } = useAct()
  const { data: config } = useConfig()

  const work: Work = preset === 'custom' ? { kind: 'custom', text: text.trim() } : READY[preset]
  const stroops = amount(budget)
  const wrong = !stroops ? 'Write the budget in XLM, like 4 or 2.5.' : stroops > xlmToStroops('1000') ? 'This site’s play money is enough for a budget of 1,000 XLM.' : preset === 'custom' && !text.trim() ? 'Describe the work.' : preset === 'custom' && !summary.trim() ? 'Say in a line what the work is, so that hosts know whether to bid.' : workProblem(work)
  const lock = stroops && config ? lockFor(stroops, config, { most: MOST, larger: LARGER }) : undefined
  const posting = (): Posting => ({ work, summary: preset === 'custom' ? summary : undefined, budget: stroops!, lock, weights: WEIGHTS.find(([id]) => id === care)![2], window, maxTime, minRating })

  return (
    <section className="page">
      <h1>Post a job</h1>
      <p className="lead">You need no wallet: this page makes a testnet account with play money for you, and keeps it in this browser.</p>
      <div className="split post">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void act('post', async () => {
              const { id } = await post(posting())
              location.hash = `#/job/${id}`
            })
          }}
        >
          <fieldset disabled={busy !== undefined}>
            <Choice
              label="The work"
              options={[
                ['primes', 'Count primes'],
                ['hash', 'Hash chain'],
                ['custom', 'Something else'],
              ]}
              value={preset}
              set={setPreset}
              hint={preset === 'custom' ? 'For a person or an agent. The demo hosts are machines, and leave these alone.' : 'The demo hosts do this kind of work by themselves.'}
            />
            {preset === 'custom' && (
              <>
                <Field label="The job in full" hint="Only the winner reads this">
                  <textarea rows={5} maxLength={4096} value={text} onChange={(e) => setText(e.target.value)} />
                </Field>
                <Field label="What everyone may know" hint="Enough to tell whether one can do it, and no more">
                  <input maxLength={160} value={summary} onChange={(e) => setSummary(e.target.value)} />
                </Field>
              </>
            )}
            <Field label="Your budget" unit="XLM" hint="The most you pay. Sealed until bidding is over">
              <input inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />
            </Field>
            <Choice label="Bidding stays open for" options={WINDOWS} value={window} set={setWindow} hint="Short if it is urgent, longer for more bids" />
            <Choice label="Time for the work, at most" options={TIMES} value={maxTime} set={setMaxTime} />
            <Choice label="What matters most" options={WEIGHTS.map(([id, name]) => [id, name])} value={care} set={setCare} />
            <Choice label="Who may bid" options={HOSTS} value={minRating} set={setMinRating} hint={minRating ? 'Fewer bids, and maybe none while the market is young' : 'The rating still counts when the bids are weighed'} />
          </fieldset>
          {error && <p className="error">{sentence(error)}</p>}
          <button className="button" disabled={busy !== undefined || !!wrong}>
            {busy ? (me.address('client') ? 'Sealing and posting it' : 'Making your account') : 'Seal and post it'}
          </button>
        </form>
        <Sealed work={work} summary={preset === 'custom' ? summary.trim() : summarize(work).text} budget={stroops} lock={lock} config={config} wrong={wrong} window={window} care={WEIGHTS.find(([id]) => id === care)!} maxTime={maxTime} />
      </div>
      <YourJobs />
    </section>
  )
}

function amount(text: string): bigint | undefined {
  try {
    const n = xlmToStroops(text.trim())
    return n > 0n ? n : undefined
  } catch {
    return undefined
  }
}

/** The job as the chain will show it, next to what only you will know. */
function Sealed({ work, summary, budget, lock, config, wrong, window, care, maxTime }: { work: Work; summary: string; budget?: bigint; lock?: bigint; config?: MarketConfig; wrong: string | null; window: number; care: (typeof WEIGHTS)[number]; maxTime: number }) {
  const { price, rating, time } = care[2]
  const inside = work.kind === 'custom' ? work.text : work.kind === 'primes' ? `Count the primes up to ${work.n.toLocaleString('en')}` : work.kind === 'hash' ? `Hash "${work.input}" ${work.rounds.toLocaleString('en')} times over` : ''
  return (
    <div className="preview">
      <div>
        <h2>
          <Phase of="full" />
          Everyone sees
        </h2>
        <p className="say">{summary || <span className="muted">Your line about the work</span>}</p>
        <ul>
          <li>{lock ? xlm(lock) : 'A round sum'} in escrow, more than the budget by a part that chance decides</li>
          <li>Bidding for {span(window)}, then up to {span(maxTime)} for the work</li>
          <li>
            Price counts for {price}, rating for {rating}, time for {time}
          </li>
        </ul>
      </div>
      <div className="sealed">
        <h2>
          <Phase of="dark" />
          Sealed
        </h2>
        <p className="say">{inside || <span className="muted">The job in full</span>}</p>
        <ul>
          <li>{budget ? `A budget of ${xlm(budget)}` : 'Your budget'}, until bidding is over</li>
          <li>The job itself, but for the operator and the winner</li>
        </ul>
      </div>
      <p className="fine">
        {wrong ?? `${OPERATOR_URL ? 'Paid with one x402 request, straight into the contract.' : 'Your account sends the money to the contract.'} What the job does not cost comes back to you${config ? `, all but the ${xlm(config.postFee)} that posting costs` : ''}.`}
      </p>
    </div>
  )
}
