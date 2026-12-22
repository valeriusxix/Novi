/**
 * One-time testnet setup:
 *   1. makes (or reuses) the admin, relay, renter and host-owner accounts and funds them with Friendbot
 *   2. uploads the host registry and channel contracts
 *   3. deploys the host registry
 *
 * Run `npm run build:contracts` first. Safe to run again: it reuses what exists.
 */
import { readFileSync } from 'node:fs'
import { Address } from '@stellar/stellar-sdk'
import { deployContract, friendbot, rpcServer, uploadWasm } from '../packages/core/src/index.ts'
import { key, load, logTx, save } from './lib/state.ts'

const WASM_DIR = new URL('../contracts/target/wasm32v1-none/release/', import.meta.url)

async function main() {
  const s = load()
  const server = rpcServer()

  console.log('Accounts')
  for (const role of ['admin', 'relay', 'renter', 'hostOwner'] as const) {
    const kp = key(s, role)
    await friendbot(kp.publicKey())
    console.log(`  ${role.padEnd(9)} ${kp.publicKey()}`)
  }
  const admin = key(s, 'admin')

  console.log('Contracts')
  for (const [name, file] of [['registry', 'host_registry.wasm'], ['channel', 'channel.wasm']] as const) {
    const wasm = readFileSync(new URL(file, WASM_DIR))
    const up = await uploadWasm(server, admin, wasm)
    s.wasm[name] = up.wasmHash
    save(s)
    if (up.tx) logTx(s, `upload ${name} wasm`, up.tx)
    else console.log(`  ${name} wasm already on testnet (${up.wasmHash.slice(0, 12)}…)`)
  }

  // A registry deployed from older code is replaced, so fixes to the contract reach testnet.
  if (s.contracts.registry && s.deployedWasm?.registry !== s.wasm.registry) {
    console.log(`  host registry ${s.contracts.registry} runs older code; deploying a new one`)
    s.contracts.registry = undefined
    s.hostId = undefined
  }
  if (!s.contracts.registry) {
    const { contractId, tx } = await deployContract(server, admin, s.wasm.registry!, [
      new Address(admin.publicKey()).toScVal(),
      new Address(key(s, 'relay').publicKey()).toScVal(),
    ])
    s.contracts.registry = contractId
    s.deployedWasm = { ...s.deployedWasm, registry: s.wasm.registry }
    save(s)
    logTx(s, 'deploy host registry', tx)
  }
  console.log(`  host registry ${s.contracts.registry}`)
  console.log('\nDone. Next: npm run testnet:channel')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
