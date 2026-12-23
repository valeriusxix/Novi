import { useEffect, useState } from 'react'

/** The time in unix seconds, renewed every `everyMs`. 0 is not at all. */
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    if (!everyMs) return
    const timer = setInterval(() => setNow(Date.now() / 1000), everyMs)
    return () => clearInterval(timer)
  }, [everyMs])
  return now
}
