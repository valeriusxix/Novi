/**
 * The whole market on this machine: a Stellar network that runs the real
 * contracts (tools/localnet), a beacon of its own, and then the same setup and
 * end-to-end run as on testnet. Needs Rust and no internet.
 *
 *   npm run local            set up, run everything end to end, stop
 *   npm run local -- --browser  the same, and then rent through the site in a browser (see site-check.ts)
 *   npm run local -- --site  set up, then keep a relay, five hosts and the site running
 *   npm run local -- --stay  set up and keep only the network running
 */
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { LocalBeacon } from '../packages/core/src/index.ts'
import { ROOT, start, startScript, stopAll, until } from './lib/processes.ts'

const RPC_PORT = 8000

const build = (what: string, args: string[]) => {
  console.log(`Building ${what} (the first time takes a few minutes)`)
  execFileSync(args[0], args.slice(1), { cwd: ROOT, stdio: 'inherit' })
}
if (!existsSync(`${ROOT}contracts/target/wasm32v1-none/release/market.wasm`)) build('the contracts', ['npm', 'run', '-s', 'build:contracts'])
if (!existsSync(`${ROOT}tools/localnet/target/release/localnet`)) build('the local network', ['cargo', 'build', '--release', '--manifest-path', 'tools/localnet/Cargo.toml'])

const beacon = new LocalBeacon(Math.floor(Date.now() / 1000) - 3600, 1)
const beaconServer = createServer((req, res) => {
  const round = req.url?.match(/^\/public\/(\d{1,15})$/)?.[1]
  const signature = round && beacon.signature(BigInt(round))
  res.writeHead(signature ? 200 : 404, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
  res.end(JSON.stringify(signature ? { round: Number(round), signature } : { error: 'not yet' }))
})
await new Promise<void>((r) => beaconServer.listen(0, '127.0.0.1', r))

Object.assign(process.env, {
  MARKET_RPC_URL: `http://127.0.0.1:${RPC_PORT}`,
  MARKET_FRIENDBOT_URL: `http://127.0.0.1:${RPC_PORT}/friendbot`,
  MARKET_BEACON: JSON.stringify(beacon.info([`http://127.0.0.1:${(beaconServer.address() as AddressInfo).port}`])),
  MARKET_STATE: 'local',
  MARKET_STATE_DIR: 'none',
  MARKET_WINDOW_SECONDS: '10',
  MARKET_E2E_FUND: 'plain', // the private pool is on testnet
})
rmSync(`${ROOT}.market/local.json`, { force: true }) // the network starts empty
// Read only now, because it goes by the settings above.
const { load, serverSettings } = await import('./lib/state.ts')

const run = (name: string, file: string) =>
  new Promise<void>((resolve, reject) => startScript(name, file).on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${name} failed`)))))

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopAll()
    process.exit(0)
  })
}
try {
  if (await fetch(process.env.MARKET_RPC_URL!).then(() => true, () => false)) throw new Error(`Something already runs on port ${RPC_PORT}: another local market? Stop it first.`)
  start('network', [`${ROOT}tools/localnet/target/release/localnet`, String(RPC_PORT), '1000'])
  await until('the local network', () => fetch(process.env.MARKET_RPC_URL!).then((r) => r.ok))
  await run('setup', 'scripts/setup.ts')
  if (process.argv.includes('--site')) {
    const settings = serverSettings(load())
    startScript('relay', 'apps/relay/src/serve.ts', { ...settings, PORT: '8787' })
    start('site', [process.execPath, 'node_modules/vite/bin/vite.js', 'apps/site'], {
      VITE_MARKET_CONTRACT: settings.MARKET_CONTRACT,
      VITE_MARKET_RELAY_URL: 'http://127.0.0.1:8787',
      VITE_MARKET_RPC_URL: process.env.MARKET_RPC_URL!,
      VITE_MARKET_FRIENDBOT_URL: process.env.MARKET_FRIENDBOT_URL!,
      VITE_MARKET_BEACON: process.env.MARKET_BEACON!,
    })
    await new Promise(() => undefined)
  }
  if (process.argv.includes('--stay')) {
    console.log('\nThe network is up. In another terminal, set these and run what you like:')
    for (const [k, v] of Object.entries(process.env)) if (k.startsWith('MARKET_')) console.log(`export ${k}='${v}'`)
    await new Promise(() => undefined)
  }
  await run('e2e', 'scripts/e2e.ts')
  if (process.argv.includes('--browser')) await run('site', 'scripts/site-check.ts')
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
} finally {
  stopAll()
  beaconServer.close()
}
