import type { ReactNode } from 'react'
import { TESTNET } from '@market/core'
import { IS_LOCAL } from './config.ts'
import { short } from './words.ts'

/** A new moon is what nobody sees, a full one what is known. Half is part of it. */
export function Phase({ of }: { of: 'dark' | 'half' | 'full' | 'gone' }) {
  return (
    <svg className="phase" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" className={of === 'full' ? 'moon-full' : 'moon-dark'} />
      {of === 'half' && <path d="M8 2a6 6 0 0 1 0 12z" className="moon-full" />}
      {of === 'gone' && <path d="M4.5 11.5l7-7" className="moon-cross" />}
    </svg>
  )
}

/** A contract, account or transaction, with a link to the explorer when there is one. */
export function OnChain({ kind, id, children }: { kind: 'tx' | 'contract' | 'account'; id: string; children?: ReactNode }) {
  const text = children ?? short(id)
  if (IS_LOCAL) return <span className="mono" title={id}>{text}</span>
  return (
    <a className="mono quiet" title={id} href={`${TESTNET.explorer}/${kind}/${id}`} target="_blank" rel="noreferrer">
      {text}
    </a>
  )
}

export function Facts({ children }: { children: ReactNode }) {
  return <dl className="facts">{children}</dl>
}
export function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  )
}

/** A host's rating out of 1000, as the contract keeps it, on a scale of five. */
export function Rating({ of }: { of: number }) {
  return (
    <span className="rating" title={`${of} out of 1000`}>
      <span className="bar">
        <span style={{ width: `${of / 10}%` }} />
      </span>
      <span className="mono">{(of / 200).toFixed(1)}</span>
    </span>
  )
}

export function Field({ label, hint, unit, children }: { label: string; hint?: ReactNode; unit?: string; children: ReactNode }) {
  return (
    <label className="labelled">
      {label}
      <span className={unit ? 'field' : 'field plain'}>
        {children}
        {unit}
      </span>
      {hint && <small>{hint}</small>}
    </label>
  )
}

/** One of a few values, as a row of buttons. */
export function Choice<T extends string | number>({ label, hint, options, value, set }: { label: string; hint?: string; options: [T, string][]; value: T; set: (v: T) => void }) {
  return (
    <fieldset className="pick">
      <legend>{label}</legend>
      <div>
        {options.map(([v, text]) => (
          <label key={v}>
            <input type="radio" name={label} checked={v === value} onChange={() => set(v)} />
            <span>{text}</span>
          </label>
        ))}
      </div>
      {hint && <small>{hint}</small>}
    </fieldset>
  )
}
