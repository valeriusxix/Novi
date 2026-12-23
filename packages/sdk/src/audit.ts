import { Beacon, checkEvidence, type BeaconInfo, type Job, type MarketContract } from '@market/core'

/**
 * Watching the operator.
 *
 * The contract makes the operator pick the winner by the rules, among the bids
 * that could be opened. That a bid could not be opened is the one thing the
 * operator just says, because no contract can try a box. But it has to put its
 * evidence next to the box, and with that anyone can try it.
 */
export interface LeftOut {
  hostId: number
  /**
   * - `true`: the box really does not open, or was not signed by whoever bid.
   * - `false`: the operator left out a good bid. It cannot be trusted.
   * - `undefined`: that cannot be told, as the box or the evidence is not there (any more).
   */
  fair: boolean | undefined
}

const beacons = new WeakMap<BeaconInfo, Beacon>()
function beaconOf(info: BeaconInfo): Beacon {
  const beacon = beacons.get(info) ?? new Beacon(info)
  beacons.set(info, beacon)
  return beacon
}

/** The bids that the operator left out of a job, and whether it had a reason. */
export async function checkLeftOut(market: MarketContract, job: Job, beacon: BeaconInfo | Pick<Beacon, 'signature'>): Promise<LeftOut[]> {
  const out = job.bids.filter((b) => b.unreadable)
  if (out.length === 0) return []
  const signature = await ('signature' in beacon ? beacon : beaconOf(beacon)).signature(job.round)
  return Promise.all(
    out.map(async ({ hostId, commitment }) => {
      const [box, evidence] = await Promise.all([market.sealed(job.id, hostId), market.evidence(job.id, hostId)])
      const fair = box && evidence && checkEvidence({ commitment, box }, { tag: market.tag(job.id), who: hostId, round: job.round }, evidence.sealKey, signature, evidence)
      return { hostId, fair }
    }),
  )
}
