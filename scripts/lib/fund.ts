import { spawn } from 'node:child_process'
import { Keypair, Operation, rpc } from '@stellar/stellar-sdk'
import { sendClassicOp, stroopsToXlm } from '../../packages/core/src/index.ts'
import { logTx, save, type State } from './state.ts'

const BIN = new URL('../../tools/private-fund/target/release/market-private-fund', import.meta.url).pathname
const SESSION_FEE_FLOAT = '3'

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
 * Make a fresh session account and fund it through Nethermind's private pool:
 * the relay creates the account with a little XLM for fees, then the renter
 * deposits into the pool, transfers the note privately to the session's keys,
 * and the session withdraws to itself. Returns the session key and the amount
 * it withdrew (stroops).
 */
export async function fundSessionPrivately(opts: {
  server: rpc.Server
  state: State
  renter: Keypair
  relay: Keypair
  deposit: bigint
}): Promise<{ session: Keypair; withdrawn: bigint }> {
  const { server, state: s, renter, relay, deposit } = opts
  const session = Keypair.random()
  s.keys.session = session.secret()
  save(s)

  const created = await sendClassicOp(server, relay, Operation.createAccount({ destination: session.publicKey(), startingBalance: SESSION_FEE_FLOAT }))
  console.log(`  session ${session.publicKey()}`)
  logTx(s, `create session account with ${SESSION_FEE_FLOAT} XLM for fees`, created.hash)

  const steps = await runFundTool({
    MARKET_RENTER_SECRET: renter.secret(),
    MARKET_SESSION_SECRET: session.secret(),
    MARKET_DEPOSIT_STROOPS: deposit.toString(),
  })
  let withdrawn = 0n
  for (const { step, data } of steps) {
    if (step === 'deposit') logTx(s, `renter deposits ${stroopsToXlm(BigInt(String(data.amount)))} XLM into the pool`, String(data.tx))
    if (step === 'transfer') (data.txs as string[]).forEach((h) => logTx(s, 'renter transfers the note privately (amount and recipient hidden)', h))
    if (step === 'withdraw') {
      withdrawn = BigInt(String(data.amount))
      ;(data.txs as string[]).forEach((h) => logTx(s, `session withdraws ${stroopsToXlm(withdrawn)} XLM from the pool`, h))
    }
  }
  if (withdrawn === 0n) throw new Error('The session account received nothing from the pool')
  return { session, withdrawn }
}
