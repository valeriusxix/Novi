import { useEffect, useState } from 'react'
import { chargedReceipts } from '../../../packages/core/src/index.ts'
import { auditChannel, type ChannelAudit } from '../../../packages/sdk/src/index.ts'
import { market } from './chain.ts'
import { fromText, takeReceipts, toText, type ReceiptFile } from './receipts.ts'
import { OnChain } from './ui.tsx'
import { count, xlm } from './words.ts'

const ENDED = { done: 'Finished', stopped: 'Stopped at the budget', failed: 'Failed' }

export function ReceiptsPage() {
  const [file, setFile] = useState<ReceiptFile | undefined>(takeReceipts)
  const [error, setError] = useState<string>()
  const read = (text: string) => {
    try {
      setFile(fromText(text))
      setError(undefined)
    } catch (e) {
      setFile(undefined)
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    <section className="page">
      <h1>Check receipts</h1>
      <p className="lead">
        The operator signs a receipt for every job, and puts one fingerprint of them all on chain when a payment channel closes. Whoever holds the receipts can check them here: that none
        is missing or changed, and that each host was paid what the receipt says. The file stays in your browser.
      </p>
      <label className="drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => (e.preventDefault(), void e.dataTransfer.files[0]?.text().then(read))}>
        <input type="file" accept=".json,application/json" onChange={(e) => void e.target.files?.[0]?.text().then(read)} />
        <strong>Choose a receipts file</strong>
        <span>or drop it here. You get one from the Rent page, or from the SDK</span>
      </label>
      {error && <p className="error">{error}</p>}
      {file && <Checked key={file.channel + file.receipts.length} file={file} />}
    </section>
  )
}

function Checked({ file }: { file: ReceiptFile }) {
  const [audit, setAudit] = useState<ChannelAudit>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    let gone = false
    market
      .config()
      .then((c) => auditChannel(market, file.channel, c.relay, file.receipts))
      .then((a) => !gone && setAudit(a))
      .catch(() => !gone && setError('The chain could not be read just now. Try again in a moment.'))
    return () => {
      gone = true
    }
  }, [file])
  return (
    <>
      <div className="verdict">
        <h2>{error ?? (audit ? (audit.ok ? 'Every receipt matches the chain' : 'Something does not match') : 'Checking against the chain')}</h2>
        {audit && (
          <p>
            {count(audit.count, 'receipt')}, {xlm(audit.total)} in all, for channel <OnChain kind="contract" id={file.channel} />
          </p>
        )}
        {audit?.problems.map((p) => (
          <p key={p} className="error">
            {p.charAt(0).toUpperCase() + p.slice(1)}
          </p>
        ))}
      </div>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Auction</th>
              <th>Host</th>
              <th>How it ended</th>
              <th className="n">Seconds</th>
              <th className="n">Price a second</th>
              <th className="n">Cost</th>
            </tr>
          </thead>
          <tbody>
            {chargedReceipts(file.receipts).map(({ receipt: r }) => (
              <tr key={r.job}>
                <td>
                  <a className="row-link" href={`#/auction/${r.auction}`}>
                    {r.auction}
                  </a>
                </td>
                <td>Host {r.hostId}</td>
                <td>{ENDED[r.outcome]}</td>
                <td className="n mono">{r.seconds}</td>
                <td className="n mono">{xlm(r.pricePerSec)}</td>
                <td className="n mono">{xlm(r.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <a className="button second" download={`receipts-${file.channel.slice(0, 6)}.json`} href={URL.createObjectURL(new Blob([toText(file)], { type: 'application/json' }))}>
        Save these receipts
      </a>
    </>
  )
}
