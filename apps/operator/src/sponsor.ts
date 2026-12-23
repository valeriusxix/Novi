import { hkdfSync } from 'node:crypto'
import { Keypair } from '@stellar/stellar-sdk'

/** The account that pays other people's fees. It follows from the operator's secret, so there is one secret to keep. */
export const sponsorOf = (operator: Keypair): Keypair => Keypair.fromRawEd25519Seed(Buffer.from(hkdfSync('sha256', operator.rawSecretKey(), '', 'market/sponsor/2', 32)))
