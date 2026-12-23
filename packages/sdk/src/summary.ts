import type { Work } from '@market/core'

/**
 * What a job shows of itself before it has a winner. A host has to know enough
 * to price it, and not more: what kind of work it is, and roughly how much.
 */
export interface Summary {
  text: string
  /** Seconds one ordinary CPU core needs, rounded up to a coarse step. Unknown for custom work. */
  coreSeconds?: number
}

/** 1, 2, 5, 10, 20, 50… so that the size says little about the job. */
function coarse(seconds: number): number {
  for (let step = 1; ; step *= 10) for (const n of [1, 2, 5]) if (n * step >= seconds) return n * step
}

const sized = (what: string, seconds: number): Summary => {
  const coreSeconds = coarse(seconds)
  return { text: `${what}, about ${coreSeconds} core-second${coreSeconds === 1 ? '' : 's'} of work.`, coreSeconds }
}

/** A fair summary of work the market knows. For custom work the client has to say something itself. */
export function summarize(work: Work): Summary {
  switch (work.kind) {
    case 'primes':
      return sized('Count prime numbers', work.n / 100_000_000)
    case 'hash':
      return sized('Compute a chain of SHA-256 hashes', work.rounds / 1_000_000)
    case 'generate':
      return sized('Write a short text with a small language model', 5 + work.maxTokens / 20)
    case 'custom':
      return { text: 'Custom work, described to the winner.' }
  }
}

/** How much work a summary says it is, for hosts that bid by themselves. */
export function coreSecondsIn(summary: string): number | undefined {
  const n = Number(/about (\d+) core-seconds?\b/.exec(summary)?.[1])
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}
