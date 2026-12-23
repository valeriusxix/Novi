import { spawn } from 'node:child_process'
import { Keypair, Operation, rpc } from '@stellar/stellar-sdk'
import { sendClassicOp, stroopsToXlm } from '@market/core'
import { logTx, save, type State } from './state.ts'

const BIN = new URL('../../tools/private-fund/target/release/market-private-fund', import.meta.url).pathname
/** What the new account starts with: the least an account must hold, and the fee for taking its money out of the pool. */
const START = '3'

interface Step {
  step: string
  data: Record<string, unknown>
}

function runFundTool(env: Record<string, string>): Promise<Step[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, [], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.on('error', reject)
    child.on('close', (code) => {
      const steps = out
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => JSON.parse(l) as Step)
      if (code !== 0) reject(new Error(`private-fund exited with ${code} after ${steps.map((s) => s.step).join(', ') || 'no steps'}`))
      else resolve(steps)
    })
  })
}

/**
 * Make a new account and move money to it through Nethermind's private pool,
 * so that nothing on chain links it to `from`: `from` deposits, passes the note
 * on privately, and the new account takes it out. `starter`, which many
 * accounts have in common, gives it what an account must have to exist.
 */
export async function fundPrivately(opts: { server: rpc.Server; state: State; from: Keypair; starter: Keypair; amount: bigint }): Promise<{ account: Keypair; received: bigint }> {
  const { server, state: s, from, starter, amount } = opts
  const account = Keypair.random()
  s.keys.fresh = account.secret()
  save(s)

  const created = await sendClassicOp(server, starter, Operation.createAccount({ destination: account.publicKey(), startingBalance: START }))
  logTx(s, `create a fresh account with ${START} XLM`, created.hash)

  const steps = await runFundTool({ MARKET_FROM_SECRET: from.secret(), MARKET_TO_SECRET: account.secret(), MARKET_DEPOSIT_STROOPS: amount.toString() })
  let received = 0n
  for (const { step, data } of steps) {
    if (step === 'deposit') logTx(s, `the client deposits ${stroopsToXlm(BigInt(String(data.amount)))} XLM into the private pool`, String(data.tx))
    if (step === 'transfer') (data.txs as string[]).forEach((h) => logTx(s, 'it passes the note on privately (amount and receiver hidden)', h))
    if (step === 'withdraw') {
      received = BigInt(String(data.amount))
      ;(data.txs as string[]).forEach((h) => logTx(s, `the fresh account takes ${stroopsToXlm(received)} XLM out of the pool`, h))
    }
  }
  if (received === 0n) throw new Error('the fresh account received nothing from the pool')
  return { account, received }
}
