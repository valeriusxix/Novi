import type { Keypair } from '@stellar/stellar-sdk'
import { sealKeyFrom, type SealKey } from '@market/core'

/** The key that complaints are sealed for, from its own secret and not the account's: one can be replaced without the other. */
export const judgeSealKey = (secret: Keypair): SealKey => sealKeyFrom(secret.rawSecretKey(), 'judge')
