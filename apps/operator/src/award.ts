import {
  budgetTag,
  CLIENT,
  handoverProblem,
  isSealKey,
  openJob,
  openOffer,
  sealHandover,
  type AwardArgs,
  type FullJob,
  type Job,
  type MarketContract,
  type OpenedOffer,
  type SealKey,
} from '@market/core'
import type { Prover, Slot } from '@market/prover'

/** The operator's keys and helpers for awarding jobs. */
export interface Bench {
  market: MarketContract
  sealKey: SealKey
  prover: Pick<Prover, 'prove'>
}

/** What the client sealed: the most it pays, and the full job. Or what is wrong with it. */
async function openPosting(job: Job, signature: string, { market, sealKey }: Bench): Promise<{ budget: OpenedOffer; full: FullJob } | { problem: string }> {
  const { client, terms, escrow } = job
  const [box, letter] = await Promise.all([market.sealed(job.id, CLIENT), market.paper(job.id, 'job')])
  if (!box || !letter) return { problem: 'the sealed budget or job is no longer kept' }
  const sealed = openOffer({ commitment: terms.budget, box }, { tag: budgetTag(market.id, client, terms.details), who: CLIENT, round: job.round }, sealKey, signature)
  if (!('opened' in sealed)) return { problem: 'the budget does not open' }
  // What was locked, less the price of posting. After the first award this is the budget itself.
  if (sealed.opened.price > escrow) return { problem: 'the budget is more than was locked' }
  const full = openJob(letter, client, terms.details, sealKey)
  if (!full) return { problem: 'the sealed job does not open, or is no job' }
  // No host is made to deal with a job that is not what it says: handing it back would cost the host.
  const problem = handoverProblem(job, full)
  return problem ? { problem } : { budget: sealed.opened, full }
}

/** Whether a bid takes part, by the same rule as in the contract: every bid that opens at first, and those that stand by after that. */
const takesPart = (job: Job, slot: number) => {
  const { standby, tried, unreadable } = job.bids[slot]
  return job.state === 'open' || (standby && !tried && !unreadable)
}

/**
 * Open everything about a job whose bidding is over, pick the winner and prove
 * it. `signature` is the beacon's for the job's round: before that is out,
 * nothing here opens, for the operator as for anyone else.
 */
export async function workOutAward(job: Job, signature: string, bench: Bench): Promise<AwardArgs | { problem: string }> {
  const { market, sealKey, prover } = bench
  const posting = await openPosting(job, signature, bench)
  if ('problem' in posting) return posting
  const { budget, full } = posting
  const tag = market.tag(job.id)

  const unreadable: AwardArgs['unreadable'] = []
  const slots = await Promise.all(
    job.bids.map(async ({ hostId, rating, commitment }, slot): Promise<Slot> => {
      const out = { hostId, rating, out: commitment }
      if (!takesPart(job, slot)) return out
      const box = await market.sealed(job.id, hostId)
      if (!box) throw new Error(`the bid of host ${hostId} is no longer kept`)
      const bid = openOffer({ commitment, box }, { tag, who: hostId, round: job.round }, sealKey, signature)
      if ('opened' in bid) return { hostId, rating, opened: bid.opened }
      unreadable.push({ slot, ...bid.evidence })
      return out
    }),
  )
  const { terms } = job
  const { winner, price, time, proof } = await prover.prove({ tag, limits: { budget: budget.price, maxTime: terms.maxTime, weights: terms.weights }, budgetSalt: budget.salt, slots })
  return { winner, price, time, budget: budget.price, unreadable, proof, handover: await handOver(full, winner, job, market) }
}

/** The full job, sealed for its winner. A winner whose key is no key gets nothing it could read, which is its own doing. */
async function handOver(full: FullJob, winner: number | undefined, job: Job, market: MarketContract): Promise<Uint8Array> {
  if (winner === undefined) return new Uint8Array(0)
  const { boxKey } = await market.host(job.bids[winner].hostId)
  return isSealKey(boxKey) ? sealHandover(full, market.tag(job.id), boxKey) : new Uint8Array(0)
}
