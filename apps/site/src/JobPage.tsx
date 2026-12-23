import { useState } from 'react'
import { BEACON, CLIENT, isOver, RESULT_FORM, roundTime, score, WORK_KINDS, xlmToStroops, type Job, type Offer, type WorkKind } from '@market/core'
import { checkLeftOut } from '@market/sdk'
import { bid, me, useAct } from './account.ts'
import { isLive, jobSteps, market, useJob, useLive, type Step } from './chain.ts'
import { MARKET } from './config.ts'
import { useNow } from './now.ts'
import { describe, Round, shownFrom } from './Round.tsx'
import { Choice, Fact, Facts, Field, OnChain, Phase } from './ui.tsx'
import { clock, count, day, kindName, sentence, span, standing, xlm } from './words.ts'
import { Join, useMyHost } from './WorkPage.tsx'

export function JobPage({ id }: { id: number }) {
  const { data: j, failed, again } = useJob(id)
  const now = useNow(j && isLive(j) ? 500 : 5000)
  if (!j) {
    return (
      <section className="page">
        <h1>Job {id}</h1>
        <p className="lead">{failed ? 'This job could not be read. It may not exist, or Stellar testnet is not answering.' : 'Reading it from the market contract…'}</p>
      </section>
    )
  }
  return (
    <section className="page">
      <h1>
        Job {j.id}
        <span>{standing(j, now)}</span>
      </h1>
      <p className="lead say">{j.terms.summary}</p>
      <div className="split">
        <div className="stage">
          <Round shown={shownFrom(j, now)} label={describe(j)} />
        </div>
        <Story j={j} />
      </div>
      <YourPart j={j} now={now} again={again} />
      <h2>What is sealed on chain</h2>
      <p className="lead">The budget and each bid: a fingerprint that cannot be changed later, and a box with the numbers in it. Until the beacon’s round comes out, this is all anyone has.</p>
      <Boxes j={j} />
      <Steps j={j} />
    </section>
  )
}

function Story({ j }: { j: Job }) {
  const { terms: t, winner } = j
  const w = t.weights
  return (
    <Facts>
      <Fact name="Work">
        {kindName(t.kind)}, in at most {span(t.maxTime)}
      </Fact>
      <Fact name="Client">
        <OnChain kind="account" id={j.client} />
      </Fact>
      <Fact name="Locked at first">{xlm(t.lock)}</Fact>
      <Fact name="Budget">
        <span className="seen">
          <Phase of={j.budget === undefined ? 'dark' : 'full'} />
          {j.budget === undefined ? 'Sealed until bidding is over' : xlm(j.budget)}
        </span>
      </Fact>
      <Fact name="What counts">
        Price {w.price}, rating {w.rating}, time {w.time}
      </Fact>
      <Fact name="Bidding">
        {day(j.openedAt)}, {clock(j.openedAt)} to {clock(t.closesAt)}
      </Fact>
      <Fact name="Opened by">
        Beacon round {j.round.toString()}, at {clock(roundTime(BEACON, j.round))}
      </Fact>
      {winner && j.budget !== undefined && (
        <Fact name="Winner">
          Host {winner.hostId}, for {xlm(winner.price)} in {span(winner.time)}
          <small>
            A score of {Math.round(100 * score({ price: winner.price, time: winner.time }, j.bids[winner.slot].rating, { budget: j.budget, maxTime: t.maxTime, weights: w })) / 100} out of 100, checked by the contract
            with a proof
          </small>
        </Fact>
      )}
      {!isOver(j.state) && <Fact name="In escrow now">{xlm(j.escrow)}</Fact>}
      <Fact name="Contract">
        <OnChain kind="contract" id={MARKET} />
      </Fact>
    </Facts>
  )
}

// ── What you can do about it ─────────────────────────────────────────────────

function YourPart({ j, now, again }: { j: Job; now: number; again: () => void }) {
  const isClient = j.client === me.address('client')
  const { data: host, again: hostAgain } = useMyHost()
  const slot = host ? j.bids.findIndex((b) => b.hostId === host.id) : -1
  const takesBids = j.state === 'open' && now < j.terms.closesAt
  if (isClient) return <AsClient j={j} now={now} again={again} />
  if (host === undefined) return null
  if (host && slot >= 0) return <AsHost j={j} now={now} slot={slot} hostId={host.id} again={again} />
  if (!takesBids) return null
  return (
    <Panel title="Bid for this job">
      {host ? <BidForm j={j} again={again} /> : <Join done={hostAgain} />}
    </Panel>
  )
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="yours">
      <h2>{title}</h2>
      {children}
    </div>
  )
}

function BidForm({ j, again }: { j: Job; again: () => void }) {
  const [price, setPrice] = useState('')
  const [minutes, setMinutes] = useState(String(Math.max(1, Math.min(30, Math.floor(j.terms.maxTime / 120)))))
  const [standby, setStandby] = useState<'yes' | 'no'>('yes')
  const { busy, error, act } = useAct()
  const offer = readOffer(price, minutes)
  const wrong = offer && offer.time > j.terms.maxTime ? `The client allows ${span(j.terms.maxTime)} at most.` : offer && offer.price > j.escrow ? 'That is more than there is in escrow, so it cannot be within the budget.' : undefined
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void act('bid', () => bid(j.id, offer!, standby === 'yes')).then(again)
      }}
    >
      <fieldset disabled={busy !== undefined}>
        <div className="pair">
          <Field label="Your price" unit="XLM" hint="You are paid what you ask, if it wins">
            <input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
          </Field>
          <Field label="The time you need" unit="minutes" hint="From the moment you win. Leave some room">
            <input inputMode="decimal" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
          </Field>
        </div>
        {j.terms.fallback && (
          <Choice
            label="If the winner lets the job down"
            options={[
              ['yes', 'I take over'],
              ['no', 'I am out'],
            ]}
            value={standby}
            set={setStandby}
            hint={standby === 'yes' ? 'Your deposit stays locked until there is a result' : 'You have your deposit back as soon as somebody else wins'}
          />
        )}
      </fieldset>
      <p className="fine">
        A deposit of {xlm(j.deposit)} goes with it, and comes back to you. If you win and miss the time you named, you lose it. To hand the job back once you have won costs half of it.
      </p>
      {(wrong || error) && <p className="error">{wrong ?? sentence(error!)}</p>}
      <button className="button" disabled={busy !== undefined || !offer || !!wrong}>
        {busy ? 'Sealing and sending it' : 'Seal the bid'}
      </button>
    </form>
  )
}

function readOffer(price: string, minutes: string): Offer | undefined {
  try {
    const offer = { price: xlmToStroops(price.trim()), time: Math.round(Number(minutes) * 60) }
    return offer.price > 0n && offer.time >= 1 ? offer : undefined
  } catch {
    return undefined
  }
}

function AsHost({ j, now, slot, hostId, again }: { j: Job; now: number; slot: number; hostId: number; again: () => void }) {
  const mine = me.bid(j.id)
  const won = j.winner?.hostId === hostId
  const asked = mine && (
    <p>
      You asked for {xlm(mine.price)} and {span(mine.time)}. {j.state === 'open' && 'Nobody else knows.'}
    </p>
  )
  if (j.state === 'open') return <Panel title="Your bid is in">{asked}</Panel>
  if (j.bids[slot].tried) {
    return (
      <Panel title="You gave this job up">
        {asked}
        {j.bids[slot].claims && <p>You said that this was not your fault. The judge can give you back what it cost, within a week.</p>}
      </Panel>
    )
  }
  if (j.state === 'working' && won) return <DoTheWork j={j} now={now} again={again} />
  const title = won ? { delivered: 'You delivered. The client looks at it now', paid: 'You were paid', disputed: 'The client rejected it, and the judge decides', refunded: 'The judge sided with the client', undecided: 'The judge did not decide in time' }[j.state as string] : undefined
  const waiting = !isOver(j.state) && j.bids[slot].standby && j.state !== 'delivered' && j.state !== 'disputed'
  return (
    <Panel title={title ?? (waiting ? 'Another host won, and you stand by' : 'Another bid scored better')}>
      {asked}
      {won && j.state === 'undecided' && <p>Nobody gets the price, and you and the client each lost half a deposit.</p>}
      {won && j.state === 'delivered' && j.dueAt && <p>If the client says nothing by {clock(j.dueAt)}, you are paid all the same.</p>}
    </Panel>
  )
}

function DoTheWork({ j, now, again }: { j: Job; now: number; again: () => void }) {
  const { data: found, failed } = useLive(() => me.hostIfAny()!.open(j), () => 60_000, j.startedAt)
  const [text, setText] = useState('')
  const [why, setWhy] = useState<string>()
  const { busy, error, act } = useAct()
  const left = (j.dueAt ?? 0) - now
  const canHandBack = now < (j.startedAt ?? 0) + Math.max(60, j.winner!.time / 10)
  const problem = found && 'problem' in found ? found.problem : undefined
  const work = found && 'full' in found ? found.full.work : undefined
  const kind = WORK_KINDS.find((k): k is WorkKind => k === j.terms.kind) ?? 'custom'
  return (
    <Panel title="You won. This is the job">
      {work ? <pre>{work.kind === 'custom' ? work.text : JSON.stringify(work, null, 2)}</pre> : <p>{problem ? `This is not the job you bid for: ${problem}. Hand it back. The judge will see the same, and can give you back what that costs.` : failed ? 'The job could not be read just now. This page keeps trying.' : 'Opening it…'}</p>}
      <p>
        {left > 0 ? (
          <>
            Deliver within <b className="copper">{span(left)}</b>, or you lose your deposit of {xlm(j.deposit)}.
          </>
        ) : (
          'The time you named is over, and the deposit is lost.'
        )}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void act('deliver', () => me.hostIfAny()!.deliver(j, text.trim())).then(again)
        }}
      >
        <fieldset disabled={busy !== undefined || left <= 0}>
          <Field label="Your result" hint={kind === 'custom' ? 'Only the client can read it. Put anything larger than a page behind a link' : `Write ${RESULT_FORM[kind]}. Only the client can read it`}>
            <textarea rows={6} maxLength={7000} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
          {canHandBack && why !== undefined && (
            <Field label="Why it is not your fault, if it is not" hint={`Handing it back costs ${xlm(j.deposit / 2n)} and counts in your record. If you write something here, the judge reads it and can undo that`}>
              <textarea rows={2} maxLength={1000} value={why} onChange={(e) => setWhy(e.target.value)} />
            </Field>
          )}
        </fieldset>
        {error && <p className="error">{sentence(error)}</p>}
        <div className="actions">
          <button className="button" disabled={busy !== undefined || left <= 0 || !text.trim()}>
            {busy === 'deliver' ? 'Sealing and delivering it' : 'Deliver it'}
          </button>
          {canHandBack && (
            <button type="button" className="button second" disabled={busy !== undefined} onClick={() => (why === undefined ? setWhy('') : void act('back', () => me.hostIfAny()!.handBack(j.id, why.trim() || undefined)).then(again))}>
              {busy === 'back' ? 'Handing it back' : why === undefined ? 'Hand it back' : `Hand it back for ${xlm(j.deposit / 2n)}`}
            </button>
          )}
        </div>
      </form>
    </Panel>
  )
}

function AsClient({ j, now, again }: { j: Job; now: number; again: () => void }) {
  const { busy, error, act } = useAct()
  const mine = me.job(j.id)
  const client = me.clientIfAny()!
  const problem = error && <p className="error">{sentence(error)}</p>
  switch (j.state) {
    case 'open':
      return (
        <Panel title="Your job is up">
          {mine && (
            <p>
              Your budget of {xlm(mine.budget)} is sealed. {now < j.terms.closesAt ? 'You will see the bids when everyone does: when bidding is over.' : 'The bids are being opened now.'}
            </p>
          )}
          {problem}
          {j.bids.length === 0 && now < j.terms.closesAt && (
            <button className="button second" disabled={busy !== undefined} onClick={() => void act('cancel', () => client.cancel(j.id)).then(again)}>
              {busy ? 'Calling it off' : 'Call it off'}
            </button>
          )}
        </Panel>
      )
    case 'working':
      return (
        <Panel title={`Host ${j.winner!.hostId} is at work`}>
          <p>
            It promised a result by {clock(j.dueAt!)}. If it misses that, it loses its deposit of {xlm(j.deposit)}, and the next best bid takes over. If nobody stands by, your money comes back.
          </p>
        </Panel>
      )
    case 'delivered':
    case 'disputed':
      return <Look j={j} again={again} />
    case 'paid':
      return <Result j={j} title="You approved this result" />
    case 'refunded':
      return <Panel title="The judge agreed with you"><p>Your money is back, and so is your deposit. The host lost its own.</p></Panel>
    case 'undecided':
      return <Panel title="The judge did not decide in time"><p>Nobody gets the price, and you and the host each lost half a deposit.</p></Panel>
    case 'no-winner':
    case 'cancelled':
    case 'missed':
      return <Panel title="Your money is back"><p>{j.state === 'no-winner' ? 'Every bid was over the budget or too slow.' : j.state === 'missed' ? 'The host let the job down, and nobody else stood by.' : 'The job was called off.'} What it cost to post is all that does not come back. You can post it again.</p></Panel>
    default:
      return null
  }
}

function Result({ j, title, children }: { j: Job; title: string; children?: React.ReactNode }) {
  const { data, failed } = useLive(async () => (await me.clientIfAny()!.result(j)) ?? null, () => 60_000, j.id)
  return (
    <Panel title={title}>
      {data ? <pre>{typeof data.output === 'string' ? data.output : JSON.stringify(data.output, null, 2)}</pre> : <p>{data === null ? 'There is no result here that opens with your key.' : failed ? 'The result could not be read just now. This page keeps trying.' : 'Opening the result…'}</p>}
      {children}
    </Panel>
  )
}

function Look({ j, again }: { j: Job; again: () => void }) {
  const [stars, setStars] = useState(5)
  const [reason, setReason] = useState<string>()
  const { busy, error, act } = useAct()
  const client = me.clientIfAny()!
  const mine = me.job(j.id)
  const disputed = j.state === 'disputed'
  return (
    <Result j={j} title={disputed ? 'You rejected this result' : 'The result is in'}>
      <p>{disputed ? `The judge has until ${day(j.dueAt!)}. If there is no verdict by then, nobody gets the ${xlm(j.escrow)} and you and the host each lose half a deposit. You can still settle it by approving.` : `Look at it before you decide. If you say nothing by ${clock(j.dueAt!)} on ${day(j.dueAt!)}, it counts as approved.`}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void act('approve', () => client.approve(j.id, stars)).then(again)
        }}
      >
        <fieldset disabled={busy !== undefined}>
          <Choice label="Your rating of the host" options={[1, 2, 3, 4, 5].map((n) => [n, count(n, 'star')])} value={stars} set={setStars} />
          {reason !== undefined && (
            <Field label="What is wrong with it" hint={`Only the judge reads this. You put up ${xlm(j.deposit)}, and lose it if the judge sides with the host. With no verdict in a week, nobody gets the price`}>
              <textarea rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          )}
        </fieldset>
        {error && <p className="error">{sentence(error)}</p>}
        <div className="actions">
          <button className="button" disabled={busy !== undefined}>
            {busy === 'approve' ? 'Paying the host' : `Approve and pay ${xlm(j.escrow)}`}
          </button>
          {!disputed && (
            <button
              type="button"
              className="button second"
              disabled={busy !== undefined || reason?.trim() === ''}
              onClick={() => (reason === undefined ? setReason('') : void act('reject', () => client.reject(j, reason.trim(), mine?.full)).then(again))}
            >
              {busy === 'reject' ? 'Sending it to the judge' : reason === undefined ? 'Reject it' : 'Send it to the judge'}
            </button>
          )}
        </div>
      </form>
    </Result>
  )
}

// ── What the chain has ───────────────────────────────────────────────────────

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

function Boxes({ j }: { j: Job }) {
  const { data: boxes, failed } = useLive(
    async () => new Map(await Promise.all([CLIENT, ...j.bids.map((b) => b.hostId)].map(async (who) => [who, await market.sealed(j.id, who)] as const))),
    () => 60_000,
    `${j.id}/${j.bids.length}`,
  )
  // The operator has to show why it left a bid out. Try that here, so that nobody has to take its word.
  const out = j.bids.filter((b) => b.unreadable).length
  const { data: leftOut, failed: untried } = useLive(async () => new Map((await checkLeftOut(market, j, BEACON)).map((l) => [l.hostId, l.fair])), () => 600_000, `${j.id}/${out}`)
  const whyOut = (hostId: number) => {
    if (untried) return 'Left out by the operator. The reason could not be checked just now'
    if (!leftOut?.has(hostId)) return 'Left out by the operator. Checking the reason…'
    const fair = leftOut.get(hostId)
    return fair === undefined ? 'Left out by the operator, and too long ago to check why' : fair ? 'Left out: this page tried it too, and it does not open' : 'Left out, but this page can open it. The operator broke the rules'
  }
  const row = (who: number, name: string, phase: 'dark' | 'full' | 'gone', note: string, commitment: Uint8Array) => {
    const box = boxes?.get(who)
    return (
      <li key={who}>
        <h3>
          <Phase of={phase} />
          {name}
          <span>{note}</span>
        </h3>
        <p className="mono hex">
          <b>{hex(commitment)}</b> {box ? hex(box) : boxes ? 'The box has expired from the chain’s short-term storage.' : failed ? 'The box could not be read just now.' : ''}
        </p>
      </li>
    )
  }
  return (
    <ul className="boxes">
      {row(CLIENT, 'The budget', j.budget === undefined ? 'dark' : 'full', j.budget === undefined ? 'Sealed' : `Opened: ${xlm(j.budget)}`, j.terms.budget)}
      {j.bids.map((b, i) => {
        const won = i === j.winner?.slot
        const note = b.unreadable ? whyOut(b.hostId) : b.tried ? 'Won, and let the job down' : won ? `Won: ${xlm(j.winner!.price)} in ${span(j.winner!.time)}` : j.state === 'open' ? 'Sealed' : 'Did not win, so its numbers are never shown'
        return row(b.hostId, `Host ${b.hostId}`, b.unreadable || b.tried ? 'gone' : won ? 'full' : 'dark', note, b.commitment)
      })}
    </ul>
  )
}

const ENDS = ['', '', '', '', '', 'The host is paid', 'It ends without a winner', 'It ends, as nobody else stood by', 'It is called off', 'The judge gives the client its money back', 'It ends without a verdict, and nobody gets the price']
const SAY: Record<string, (s: Step) => string> = {
  job_posted: (s) => `The job is posted, with ${xlm(s.data.lock as bigint)} in escrow`,
  bid_sealed: (s) => `Host ${s.hostId} sends a sealed bid`,
  bid_unreadable: (s) => `The operator shows why host ${s.hostId}’s bid could not be opened`,
  job_awarded: (s) => `Host ${s.hostId} wins, and the contract checks the proof`,
  host_let_down: (s) => `Host ${s.hostId} ${s.data.handed_back ? 'hands the job back' : 'misses its deadline'} and loses ${xlm(s.data.lost as bigint)}`,
  claim_answered: (s) => (BigInt(String(s.data.back)) > 0n ? `The judge gives host ${s.hostId} back ${xlm(s.data.back as bigint)}, as it was right to hand the job back` : `The judge does not give host ${s.hostId} back what handing the job back cost`),
  result_delivered: (s) => `Host ${s.hostId} delivers a sealed result`,
  result_rejected: () => 'The client rejects the result',
  job_ended: (s) => `${ENDS[Number(s.data.how)] ?? 'It ends'}${Number(s.data.stars) ? `, with ${count(Number(s.data.stars), 'star')}` : ''}`,
}

function Steps({ j }: { j: Job }) {
  const { data: steps } = useLive<Step[]>(() => jobSteps(j), () => (isLive(j) ? 5000 : 60_000), `${j.id}/${j.state}/${j.bids.length}`)
  if (!steps?.length) return null
  return (
    <>
      <h2>Every transaction</h2>
      <div className="scroll">
        <table className="log">
          <tbody>
            {steps.map((s, i) => (
              <tr key={i}>
                <td className="mono">{clock(s.at)}</td>
                <td>{(SAY[s.what] ?? (() => s.what))(s)}</td>
                <td className="n">
                  <OnChain kind="tx" id={s.tx} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
