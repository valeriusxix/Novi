import type { ReactNode } from 'react'
import { TESTNET } from '../../../packages/core/src/index.ts'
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

const local = /^http:/.test(TESTNET.rpcUrl)

/** A contract, account or transaction, with a link to the explorer when there is one. */
export function OnChain({ kind, id, children }: { kind: 'tx' | 'contract' | 'account'; id: string; children?: ReactNode }) {
  const text = children ?? short(id)
  if (local) return <span className="mono" title={id}>{text}</span>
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
