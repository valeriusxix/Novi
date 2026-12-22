/**
 * Tell a relay where this host is, and say so again every minute. The relay
 * gives no jobs to a host it has not heard from for a few minutes, and one
 * that restarted has to be told anew. `send` makes one announcement and throws
 * if it did not work. Returns a function that ends it.
 */
export function keepAnnounced(send: () => Promise<string>, opts: { log?: (msg: string) => void; error?: (msg: string) => void; everyMs?: number } = {}): () => void {
  const { log = console.log, error = console.error, everyMs = 60_000 } = opts
  let timer: NodeJS.Timeout | undefined
  let ended = false
  let failures = 0
  let known = false
  const run = async () => {
    try {
      const answer = await send()
      if (!known) log(`announced to the relay: ${answer}`)
      known = true
      failures = 0
    } catch (e) {
      // Say so the first time and then now and again, not on every try.
      if (failures % 10 === 0) error(`could not announce to the relay (${e instanceof Error ? e.message : e}), trying again`)
      known = false
      failures += 1
    }
    if (!ended) timer = setTimeout(run, failures > 0 ? Math.min(everyMs, 1000 * 2 ** Math.min(failures - 1, 6)) : everyMs)
  }
  void run()
  return () => {
    ended = true
    clearTimeout(timer)
  }
}
