import { BEACON, roundTime, type Auction } from '../../../packages/core/src/index.ts'
import { auctionSteps, isLive, market, useAuction, useLive, type Step } from './chain.ts'
import { useNow } from './now.ts'
import { describe, Round, shownFrom } from './Round.tsx'
import { Fact, Facts, OnChain, Phase } from './ui.tsx'
import { clock, count, day, kindName, short, standing, xlm } from './words.ts'
import { MARKET } from './config.ts'

export function AuctionPage({ id }: { id: number }) {
  const { data: a, failed } = useAuction(id)
  const now = useNow(a && isLive(a) ? 500 : 0)
  if (!a) {
    return (
      <section className="page">
        <h1>Auction {id}</h1>
        <p className="lead">{failed ? 'This auction could not be read. It may not exist, or Stellar testnet is not answering.' : 'Reading it from the market contract…'}</p>
      </section>
    )
  }
  return (
    <section className="page">
      <h1>
        Auction {a.id}
        <span>{standing(a, now)}</span>
      </h1>
      <div className="split">
        <div className="stage">
          <Round shown={shownFrom(a, now)} label={describe(a)} />
        </div>
        <Story a={a} />
      </div>
      <h2>What hosts put on chain</h2>
      <p className="lead">
        {a.bids.length
          ? 'A fingerprint of each price, and the price itself in a sealed box. This is all anyone can read.'
          : 'No host found the work worth the agent’s top price. Hosts stay out of an auction they cannot win at a profit.'}
      </p>
      {a.bids.length > 0 && <Boxes a={a} />}
      <Steps a={a} />
    </section>
  )
}

const SAY: Record<string, (host?: number) => string> = {
  auction_opened: () => 'The operator opens the auction',
  bid_sealed: (h) => `Host ${h} sends a sealed price`,
  bid_unreadable: (h) => `The operator shows why host ${h}’s box could not be opened`,
  auction_awarded: (h) => `Host ${h} wins, and the contract checks the proof`,
  no_winner: () => 'It ends without a winner',
  accepted: (h) => `Host ${h} takes the job`,
  job_paid: (h) => `Host ${h} is paid`,
  job_unpaid: () => 'The job ends with nothing to pay',
  forfeited: (h) => `Host ${h} did not show up, and loses part of its bond`,
}

function Steps({ a }: { a: Auction }) {
  const { data: steps } = useLive<Step[]>(() => auctionSteps(a), () => (isLive(a) ? 5000 : 60_000), `${a.id}/${a.state}/${a.bids.length}`)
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
                <td>{(SAY[s.what] ?? (() => s.what))(s.hostId)}</td>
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

function Story({ a }: { a: Auction }) {
  const beacon = roundTime(BEACON, a.round)
  return (
    <Facts>
      <Fact name="Work">{kindName(a.kind)}</Fact>
      <Fact name="Fingerprint of the job">
        <span className="mono" title={a.job}>
          {short(a.job, 8)}
        </span>
      </Fact>
      <Fact name="Agent’s limits">
        Up to {xlm(a.maxPrice)} a second, for at most {count(a.maxSeconds, 'second')}
      </Fact>
      <Fact name="Who asked">
        <span className="seen">
          <Phase of="dark" />
          Not on chain
        </span>
      </Fact>
      <Fact name="Bidding">
        {day(a.openedAt)}, {clock(a.openedAt)} to {clock(a.closesAt)}
      </Fact>
      <Fact name="Prices opened by">
        Beacon round {a.round.toString()}, at {clock(beacon)}
      </Fact>
      <Fact name="Winner">{a.winner === undefined ? 'None' : `Host ${a.winner}, checked by the contract with a proof`}</Fact>
      <Fact name="Paid">
        {a.price === undefined
          ? 'Nothing'
          : a.state === 'paid'
            ? `${xlm(a.price * BigInt(a.seconds))}, for ${count(a.seconds, 'second')} at ${xlm(a.price)}`
            : `${xlm(a.price)} a second, ${a.bids.length > 1 ? 'the runner-up’s price' : 'the agent’s top price, as it was the only bid'}`}
      </Fact>
      <Fact name="Contract">
        <OnChain kind="contract" id={MARKET} />
      </Fact>
    </Facts>
  )
}

function Boxes({ a }: { a: Auction }) {
  const { data: boxes, failed } = useLive(
    async () => new Map(await Promise.all(a.bids.map(async (b) => [b.hostId, await market.sealed(a.id, b.hostId)] as const))),
    () => 60_000,
    `${a.id}/${a.bids.length}`,
  )
  return (
    <ul className="boxes">
      {a.bids.map((b) => {
        const box = boxes?.get(b.hostId)
        return (
          <li key={b.hostId}>
            <h3>
              <Phase of={b.unreadable ? 'gone' : b.hostId === a.winner ? 'full' : 'dark'} />
              Host {b.hostId}
              <span>{b.unreadable ? 'Left out: it could not be opened, and the evidence is on chain' : b.hostId === a.winner ? 'Won' : a.winner === undefined ? 'Sealed' : 'Lost, price not shown'}</span>
            </h3>
            <p className="mono hex">
              <b>{hex(b.commitment)}</b> {box ? hex(box) : boxes ? 'The box has expired from the chain’s short-term storage.' : failed ? 'The box could not be read just now.' : ''}
            </p>
          </li>
        )
      })}
    </ul>
  )
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
