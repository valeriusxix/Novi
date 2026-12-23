import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isOver, type Job } from '@market/core'
import { MoonPainter, type Body } from './moon.ts'
import { count, countdown, span, xlm } from './words.ts'

/** The contract takes this many bids. */
const SLOTS = 16
const EASE_MS = 1400

/** Bids take their places on the ring crosswise, so that a few look like a few and not like a queue. */
const ORDER = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15]

const ease = (t: number) => 1 - (1 - t) ** 4
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/** What is drawn: a job, or a moment in one. */
export interface Shown {
  /** `out` says why a bid is not in the running any more. */
  bids: { hostId: number; out?: string }[]
  winner?: number
  /** How much of the winner is lit, from 0 to 1, and what to say under it. */
  lit?: number
  caption?: string
  /** Seconds left of bidding or of the work, and out of how many. */
  left?: { seconds: number; of: number }
  /** What to say in the middle while nobody has won. */
  middle?: { big: string; small: string }
}

const outWhy = (b: Job['bids'][number]) => (b.unreadable ? 'left out' : b.tried ? 'let the job down' : undefined)

export function shownFrom(j: Job, now: number): Shown {
  const bids = j.bids.map((b) => ({ hostId: b.hostId, out: outWhy(b) }))
  const winner = j.winner?.hostId
  if (j.state === 'open') {
    const left = j.terms.closesAt - now
    if (left <= 0) return { bids, middle: { big: 'Closed', small: j.bids.length ? 'the beacon opens the bids' : 'nobody bid' } }
    return { bids, left: { seconds: left, of: j.terms.closesAt - j.openedAt }, middle: { big: countdown(left), small: left < 60 ? 'seconds left to bid' : 'left to bid' } }
  }
  if (winner === undefined) {
    if (j.state === 'rematch') return { bids, middle: { big: 'Next', small: 'the next best bid takes over' } }
    const small = { 'no-winner': 'no bid was within the budget', missed: 'nobody else stood by', cancelled: j.bids.length ? 'the job was called off' : 'nobody bid' }[j.state as string]
    return { bids, middle: { big: 'No winner', small: small ?? '' } }
  }
  const [lit, caption] = {
    working: [0.55, 'is at work'],
    delivered: [0.78, 'has delivered'],
    disputed: [0.3, 'is before the judge'],
    paid: [1, 'did it and was paid'],
    refunded: [0.12, 'got it wrong'],
    undecided: [0.3, 'got no verdict'],
  }[j.state as string] ?? [1, 'won']
  const left = j.state === 'working' && j.dueAt && j.dueAt > now ? { seconds: j.dueAt - now, of: j.winner!.time } : undefined
  return { bids, winner, lit: lit as number, caption: caption as string, left }
}

/**
 * One job as a sky. The ring is the time that is left, and each bid is a new
 * moon on it: there, but dark. When the bids are opened only the winner comes
 * into the light, and waxes as the job goes on: at work, delivered, paid. The
 * others stay dark, as their prices do.
 */
export function Round({ shown, wide = false, label }: { shown: Shown; wide?: boolean; label: string }) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const painter = useRef<MoonPainter | null>(null)
  const bodies = useRef(new Map<number, Body>())
  const frame = useRef(0)
  const [size, setSize] = useState({ w: 0, h: 0 })
  /** Without WebGL the moons are plain discs. */
  const [plain, setPlain] = useState(false)

  useLayoutEffect(() => {
    const el = box.current!
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    painter.current = MoonPainter.on(canvas.current!)
    setPlain(!painter.current)
    const lost = () => {
      painter.current = null
      setPlain(true)
    }
    const surface = canvas.current!
    surface.addEventListener('webglcontextlost', lost)
    return () => {
      watch.disconnect()
      surface.removeEventListener('webglcontextlost', lost)
      painter.current?.dispose()
      painter.current = null
    }
  }, [])

  const { w, h } = size
  const place = useMemo(() => {
    const aside = wide && w > 960
    const ring = aside ? Math.min(h * 0.37, w * 0.205) : Math.min(h * 0.4, w * 0.36)
    const [cx, cy] = [aside ? w * 0.715 : w / 2, h * 0.5]
    const slot = (i: number, r = ring) => {
      const angle = (-90 + 11.25 + ORDER[i] * (360 / SLOTS)) * (Math.PI / 180)
      return { x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r, right: Math.cos(angle) }
    }
    // On a phone the names go above and below the moons, and the winner makes room for its own inside the ring.
    const narrow = w < 520
    return { ring, cx, cy, slot, narrow, sun: ring * (narrow ? 0.54 : 0.62), moon: ring * 0.115 }
  }, [w, h, wide])

  const { bids, winner } = shown
  const key = `${w}x${h}|${bids.map((b) => b.hostId).join()}|${winner ?? ''}|${shown.lit ?? ''}`
  useEffect(() => {
    if (!painter.current || !w || !h) return
    const { cx, cy, slot, sun, moon } = place
    const known = bodies.current
    const goal = new Map<number, Body>()
    bids.forEach(({ hostId }, i) => {
      const won = hostId === winner
      goal.set(hostId, won ? { hostId, x: cx, y: cy, r: sun, lit: shown.lit ?? 1, alpha: 1 } : { hostId, ...slot(i), r: moon, lit: 0, alpha: 1 })
    })
    const from = new Map<number, Body>()
    for (const [id, to] of goal) from.set(id, known.get(id) ?? { ...to, r: to.r * 0.7, lit: 0, alpha: 0 })
    for (const [id, was] of known) if (!goal.has(id)) goal.set(id, { ...was, alpha: 0 })
    for (const [id, was] of known) if (!from.has(id)) from.set(id, was)

    const started = performance.now()
    const dpr = Math.min(devicePixelRatio || 1, 2)
    const step = (now: number) => {
      const t = calm() ? 1 : Math.min(1, Math.max(0, (now - started) / EASE_MS))
      const k = ease(t)
      for (const [id, to] of goal) {
        const a = from.get(id)!
        const mix = (x: number, y: number) => x + (y - x) * k
        known.set(id, { hostId: id, x: mix(a.x, to.x), y: mix(a.y, to.y), r: mix(a.r, to.r), lit: mix(a.lit, to.lit), alpha: mix(a.alpha, to.alpha) })
        if (t === 1 && to.alpha === 0) known.delete(id)
      }
      // The winner passes in front of the others.
      const order = [...known.values()].sort((a, b) => a.r - b.r)
      painter.current?.draw(w, h, dpr, order, wide)
      if (t < 1) frame.current = requestAnimationFrame(step)
    }
    frame.current = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame.current)
  }, [key])

  const around = 2 * Math.PI * place.ring
  const gone = shown.left ? 1 - Math.max(0, Math.min(1, shown.left.seconds / shown.left.of)) : undefined
  return (
    <div ref={box} className="round" role="img" aria-label={label}>
      {w > 0 && (
        <svg width={w} height={h} aria-hidden="true">
          <circle cx={place.cx} cy={place.cy} r={place.ring} className="ring" />
          {gone !== undefined && (
            <circle cx={place.cx} cy={place.cy} r={place.ring} className="ring-gone" strokeDasharray={`${around * gone} ${around}`} transform={`rotate(-90 ${place.cx} ${place.cy})`} />
          )}
          {Array.from({ length: SLOTS }, (_, i) => i >= bids.length && <circle key={i} cx={place.slot(i).x} cy={place.slot(i).y} r={3} className="slot" />)}
          {plain &&
            bids.map(({ hostId }, i) =>
              hostId === winner ? (
                <circle key={hostId} cx={place.cx} cy={place.cy} r={place.sun} className={(shown.lit ?? 1) < 0.3 ? 'moon-dark' : 'moon-full'} />
              ) : (
                <circle key={hostId} cx={place.slot(i).x} cy={place.slot(i).y} r={place.moon} className="moon-dark" />
              ),
            )}
        </svg>
      )}
      <canvas ref={canvas} hidden={plain} aria-hidden="true" />
      {w > 0 &&
        bids.map(({ hostId, out }, i) => {
          if (hostId === winner) return null
          const { x, y, right } = place.slot(i, place.narrow ? place.ring : place.ring * 1.19)
          const at = place.narrow
            ? { left: x, top: y + (y < place.cy ? -1 : 1) * (place.moon + 14), transform: 'translate(-50%, -50%)' }
            : { left: x, top: y, transform: `translate(${right > 0 ? '0' : '-100%'}, -50%)` }
          return (
            <span key={hostId} className="moon-name" style={at}>
              Host {hostId}
              {out && <em>{out}</em>}
            </span>
          )
        })}
      {winner !== undefined && w > 0 && (
        <span className="moon-name winner" style={{ left: place.cx, top: place.cy + place.sun + (place.narrow ? 16 : 20) }}>
          Host {winner} {shown.caption}
        </span>
      )}
      {shown.middle && w > 0 && (
        <div className="middle" style={{ left: place.cx, top: place.cy }}>
          <strong>{shown.middle.big}</strong>
          <span>{shown.middle.small}</span>
        </div>
      )}
    </div>
  )
}

export function describe(j: Job): string {
  const bids = count(j.bids.length, 'sealed bid')
  if (j.winner) return `Job ${j.id}: ${bids}. Host ${j.winner.hostId} won, for ${xlm(j.winner.price)} in ${span(j.winner.time)}.`
  return `Job ${j.id}: ${bids}, no winner.`
}

/** Plays a finished job from its first bid, once, and again on request. */
export function useReplay(j: Job | undefined): { shown?: Shown; again: () => void; playing: boolean } {
  const [run, setRun] = useState(0)
  const [step, setStep] = useState(Infinity)
  const over = j !== undefined && isOver(j.state) && j.winner !== undefined
  const id = over ? j.id : undefined
  const bids = j?.bids.length ?? 0
  const steps = bids + 5
  useEffect(() => {
    if (id === undefined || calm()) return setStep(Infinity)
    setStep(0)
    let i = 0
    const timer = setInterval(() => {
      setStep(++i)
      if (i >= steps) clearInterval(timer)
    }, 460)
    return () => clearInterval(timer)
  }, [id, run])
  if (!j || !over) return { again: () => undefined, playing: false }
  const playing = step < steps
  const sealed = { bids: j.bids.slice(0, step).map((b) => ({ hostId: b.hostId })) }
  const shown: Shown = !playing
    ? shownFrom(j, Date.now() / 1000)
    : step <= bids
      ? { ...sealed, middle: { big: count(step, 'bid'), small: 'sealed, nobody can read them' } }
      : step <= bids + 1
        ? { ...sealed, middle: { big: 'Closed', small: 'the beacon opens the bids' } }
        : shownFrom({ ...j, state: 'working', dueAt: undefined }, 0)
  return { shown, again: () => setRun((n) => n + 1), playing }
}
