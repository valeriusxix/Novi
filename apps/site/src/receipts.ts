import { parseReceiptList, type SignedReceipt } from '../../../packages/core/src/index.ts'

/** The receipts of one payment channel, as the site saves and reads them. */
export interface ReceiptFile {
  channel: string
  receipts: SignedReceipt[]
}

let handed: ReceiptFile | undefined

/** Take receipts from the Rent page to the page that checks them. They stay in this tab. */
export const putReceipts = (channel: string, receipts: SignedReceipt[]) => (handed = { channel, receipts: [...receipts] })
export const takeReceipts = () => handed

export const toText = (f: ReceiptFile) => JSON.stringify(f, null, 2)

/** Read a file of receipts: ours, or a bare list. All must be for one channel. */
export function fromText(text: string): ReceiptFile {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('This is not JSON.')
  }
  const list = Array.isArray(json) ? json : (json as { receipts?: unknown })?.receipts
  const receipts = parseReceiptList(list)
  if (!receipts.length) throw new Error('There are no receipts in this file.')
  const channels = new Set(receipts.map((r) => r.receipt.channel))
  if (channels.size > 1) throw new Error('These receipts are from more than one channel. Check one channel at a time.')
  return { channel: [...channels][0], receipts }
}
