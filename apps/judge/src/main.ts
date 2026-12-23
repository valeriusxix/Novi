/**
 * The stand-in judge.
 *
 *   MARKET_JUDGE_SECRET  the judge's account (S...), as set in the market
 *   MARKET_CONTRACT      the market contract (C...)
 */
import { Keypair } from '@stellar/stellar-sdk'
import { MarketContract, requireEnv, rpcServer } from '@market/core'
import { Judge } from './judge.ts'

const key = Keypair.fromSecret(requireEnv('MARKET_JUDGE_SECRET'))
new Judge({ key, market: new MarketContract(rpcServer(), requireEnv('MARKET_CONTRACT')) }).start()
console.log(`judge ${key.publicKey()}`)
