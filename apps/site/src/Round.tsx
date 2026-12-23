import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Auction } from '../../../packages/core/src/index.ts'
import { MoonPainter, type Body } from './moon.ts'
import { count, xlm } from './words.ts'

/** The contract takes this many bids. */
const SLOTS = 8
const EASE_MS = 1400

const ease = (t: number) => 1 - (1 - t) ** 4
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/** What is drawn: an auction, or a moment in one. */
export interface Shown {
  bids: { hostId: number; unreadable: boolean }[]
  winner?: number
  forfeited?: boolean
  /** Seconds of bidding left, and out of how many. */
  left?: { seconds: number; of: number }
  /** What to say in the middle while nobody has won. */
  middle?: { big: string; small: string }
}

export function shownFrom(a: Auction, now: number): Shown {
  const bidding = a.state === 'open' && now < a.closesAt
  const middle = bidding
    ? { big: `${Math.ceil(a.closesAt - now)}`, small: 'seconds left to bid' }
    : a.state === 'open'
      ? now < a.closesAt + 120
        ? { big: 'Closed', small: 'waiting for the beacon' }
        : { big: 'Left open', small: 'the relay never cleared it' }
      : { big: 'No winner', small: a.bids.length ? 'no bid could be used' : 'nobody bid' }
  return {
    bids: a.bids,
    winner: a.winner,
    forfeited: a.state === 'forfeited',
    left: bidding ? { seconds: a.closesAt - now, of: a.closesAt - a.openedAt } : undefined,
    middle: a.winner === undefined ? middle : undefined,
  }
}

/**
 * One auction as a sky. The ring is the time for bidding, and each bid is a
 * new moon on it: there, but dark. When the prices are opened only the winner
 * is lit. The others stay dark, as their prices do.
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
    const ring = aside ? Math.min(h * 0.37, w * 0.24) : Math.min(h * 0.4, w * 0.36)
    const [cx, cy] = [aside ? w * 0.715 : w / 2, h * 0.5]
    const slot = (i: number, r = ring) => {
      const angle = (-90 + 22.5 + i * (360 / SLOTS)) * (Math.PI / 180)
      return { x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r, right: Math.cos(angle) }
    }
    return { ring, cx, cy, slot }
  }, [w, h, wide])

  const { bids, winner } = shown
  const key = `${w}x${h}|${bids.map((b) => b.hostId).join()}|${winner ?? ''}|${shown.forfeited ?? ''}`
  useEffect(() => {
    if (!painter.current || !w || !h) return
    const { ring, cx, cy, slot } = place
    const known = bodies.current
    const goal = new Map<number, Body>()
    bids.forEach(({ hostId }, i) => {
      const won = hostId === winner
      goal.set(hostId, won ? { hostId, x: cx, y: cy, r: ring * 0.62, lit: shown.forfeited ? 0.18 : 1, alpha: 1 } : { hostId, ...slot(i), r: ring * 0.15, lit: 0, alpha: 1 })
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
                <circle key={hostId} cx={place.cx} cy={place.cy} r={place.ring * 0.62} className={shown.forfeited ? 'moon-dark' : 'moon-full'} />
              ) : (
                <circle key={hostId} cx={place.slot(i).x} cy={place.slot(i).y} r={place.ring * 0.15} className="moon-dark" />
              ),
            )}
        </svg>
      )}
      <canvas ref={canvas} hidden={plain} aria-hidden="true" />
      {w > 0 &&
        bids.map(({ hostId, unreadable }, i) => {
          if (hostId === winner) return null
          const { x, y, right } = place.slot(i, place.ring * 1.24)
          return (
            <span key={hostId} className="moon-name" style={{ left: x, top: y, transform: `translate(${right > 0 ? '0' : '-100%'}, -50%)` }}>
              Host {hostId}
              {unreadable && <em>left out</em>}
            </span>
          )
        })}
      {winner !== undefined && w > 0 && (
        <span className="moon-name winner" style={{ left: place.cx, top: place.cy + place.ring * 0.62 + 20 }}>
          Host {winner} {shown.forfeited ? 'did not show up' : 'won'}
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

export function describe(a: Auction): string {
  const bids = count(a.bids.length, 'sealed bid')
  if (a.winner !== undefined) return `Auction ${a.id}: ${bids}. Host ${a.winner} won, at ${xlm(a.price!)} a second.`
  return `Auction ${a.id}: ${bids}, no winner yet.`
}

/** Plays a finished auction from its first bid, once, and again on request. */
export function useReplay(a: Auction | undefined): { shown?: Shown; again: () => void; playing: boolean } {
  const [run, setRun] = useState(0)
  const [step, setStep] = useState(Infinity)
  const over = a !== undefined && a.winner !== undefined
  const id = over ? a.id : undefined
  useEffect(() => {
    if (id === undefined || calm()) return setStep(Infinity)
    setStep(0)
    const steps = a!.bids.length + 3
    let i = 0
    const timer = setInterval(() => {
      setStep(++i)
      if (i >= steps) clearInterval(timer)
    }, 420)
    return () => clearInterval(timer)
  }, [id, run])
  if (!a || !over) return { again: () => undefined, playing: false }
  const playing = step < a.bids.length + 3
  const shown: Shown = playing
    ? { bids: a.bids.slice(0, step), middle: step <= a.bids.length ? { big: count(step, 'bid'), small: 'sealed, nobody can read them' } : { big: 'Closed', small: 'the beacon opens the prices' } }
    : shownFrom(a, Date.now() / 1000)
  return { shown, again: () => setRun((n) => n + 1), playing }
}
