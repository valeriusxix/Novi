import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Keypair } from '@stellar/stellar-sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { signRequest } from '../../../packages/core/src/index.ts'
import { CHANNEL_WASM, newChannel, sleep } from './testkit.ts'

/** The programs as a service manager starts and stops them: real processes, with no blockchain to reach. */

const root = fileURLToPath(new URL('../../..', import.meta.url))
const running: ChildProcess[] = []
afterEach(() => running.splice(0).forEach((p) => p.kill('SIGKILL')))

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '0.0.0.0', () => {
      const { port } = s.address() as AddressInfo
      s.close(() => resolve(port))
    })
  })

function start(program: string | string[], env: Record<string, string | undefined>) {
  const [command, ...args] = typeof program === 'string' ? [process.execPath, '--import', 'tsx', program] : program
  const child = spawn(command, args, {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MARKET_RPC_URL: 'http://127.0.0.1:1', ...env } as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  running.push(child)
  let output = ''
  child.stdout!.on('data', (d) => (output += d))
  child.stderr!.on('data', (d) => (output += d))
  const ended = new Promise<number | null>((resolve) => child.on('close', resolve))
  const says = async (what: string | RegExp) => {
    for (let i = 0; i < 400 && !(typeof what === 'string' ? output.includes(what) : what.test(output)); i++) await sleep(25)
    expect(output).toMatch(what)
  }
  return { child, ended, says, output: () => output }
}

const settings = () => {
  const relay = Keypair.random()
  return { relay, env: { MARKET_RELAY_SECRET: relay.secret(), MARKET_REGISTRY: newChannel(), MARKET_CHANNEL_WASM: CHANNEL_WASM } }
}

describe('the relay as a program', () => {
  it('serve.ts: relay and host together, stopped by SIGTERM', async () => {
    const { relay, env } = settings()
    const [port, hostPort] = [await freePort(), await freePort()]
    const p = start('apps/relay/src/serve.ts', { ...env, PORT: `${port}`, MARKET_HOST_PORT: `${hostPort}`, MARKET_HOST_SECRET: Keypair.random().secret() })
    await p.says(`market relay ${relay.publicKey()} on 0.0.0.0:${port}`)
    await p.says('keeping state in memory only')
    const info = await fetch(`http://127.0.0.1:${port}/info`)
    expect(info.headers.get('access-control-allow-origin')).toBe('*')
    expect(await info.json()).toMatchObject({ relay: relay.publicKey(), registry: env.MARKET_REGISTRY, channelWasm: CHANNEL_WASM, maxJobSeconds: 60, generate: false })
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
    // The blockchain is out of reach, which is not the client's fault and says nothing about the inside.
    const channel = newChannel()
    const refused = await fetch(`http://127.0.0.1:${port}/channels/${channel}`, { headers: { 'market-auth': signRequest(Keypair.random(), relay.publicKey(), 'GET', `/channels/${channel}`, '') } })
    expect(refused.status).toBeGreaterThanOrEqual(500)
    expect(await refused.text()).not.toMatch(/127\.0\.0\.1:1|ECONNREFUSED|\.ts/)
    p.child.kill('SIGTERM')
    expect(await p.ended).toBe(0)
    expect(p.output()).toMatch(/SIGTERM: no new jobs[\s\S]*stopped/)
    expect(p.output()).not.toContain('could not stop cleanly')
  }, 30_000)

  // A stop signal goes to the process that was started. npx and a plain npm script keep it to themselves,
  // and the relay would be cut off in the middle of its work.
  const { startCommand, drainingSeconds } = JSON.parse(readFileSync(join(root, 'railway.json'), 'utf8')).deploy
  it.each([
    ['the start command in railway.json', ['bash', '-c', startCommand as string]],
    ['npm start', ['npm', 'start']],
  ])('on Railway, %s: hears the stop signal, keeps its state on the attached disk and tells clients apart', async (_name, command) => {
    const { relay, env } = settings()
    const [port, hostPort] = [await freePort(), await freePort()]
    const disk = mkdtempSync(join(tmpdir(), 'market-disk-'))
    const p = start(command, {
      ...env,
      PORT: `${port}`,
      MARKET_HOST_PORT: `${hostPort}`,
      MARKET_HOST_SECRET: Keypair.random().secret(),
      MARKET_REQUESTS_PER_SECOND: '1',
      RAILWAY_ENVIRONMENT_ID: 'e',
      RAILWAY_VOLUME_MOUNT_PATH: disk,
    })
    await p.says(`market relay ${relay.publicKey()} on 0.0.0.0:${port}`)
    await p.says(`keeping state in ${disk}`)
    expect(readdirSync(disk)).toEqual([relay.publicKey()])
    const ask = async (client: string) => (await fetch(`http://127.0.0.1:${port}/info`, { headers: { 'x-real-ip': client } })).status
    expect([await ask('192.0.2.1'), await ask('192.0.2.1'), await ask('192.0.2.1')]).toEqual([200, 200, 429])
    expect(await ask('192.0.2.2')).toBe(200)
    p.child.kill('SIGTERM')
    expect(await p.ended).toBe(0)
    expect(p.output()).toMatch(/^stopped$/m)
    expect(drainingSeconds).toBeGreaterThan(25) // the relay's own limit for finishing up
  }, 30_000)

  it('main.ts: for this machine only, keeping its state in a private folder', async () => {
    const { relay, env } = settings()
    const port = await freePort()
    const dir = join(mkdtempSync(join(tmpdir(), 'market-run-')), 'state')
    const p = start('apps/relay/src/main.ts', { ...env, PORT: `${port}`, MARKET_STATE_DIR: dir })
    await p.says(`market relay ${relay.publicKey()} on 127.0.0.1:${port}`)
    await p.says(`keeping state in ${dir}`)
    expect((await fetch(`http://127.0.0.1:${port}/info`)).headers.get('access-control-allow-origin')).toBeNull()
    expect(readdirSync(dir)).toEqual([relay.publicKey()])
    expect(statSync(join(dir, relay.publicKey())).mode & 0o077).toBe(0)
    p.child.kill('SIGINT')
    expect(await p.ended).toBe(0)
  }, 30_000)

  it('says which setting is missing or wrong, without repeating a secret', async () => {
    const { env } = settings()
    const missing = start('apps/relay/src/main.ts', { ...env, MARKET_REGISTRY: undefined })
    const wrong = start('apps/relay/src/main.ts', { ...env, MARKET_STATE_DIR: 'none', PORT: 'eighty' })
    expect(await missing.ended).toBe(1)
    expect(await wrong.ended).toBe(1)
    expect(missing.output()).toContain('MARKET_REGISTRY')
    expect(wrong.output()).toMatch(/PORT/)
    for (const p of [missing, wrong]) expect(p.output()).not.toContain(env.MARKET_RELAY_SECRET)
  }, 30_000)

  it('the host program stops on SIGTERM too', async () => {
    const port = await freePort()
    const key = Keypair.random()
    const p = start('apps/host/src/main.ts', { MARKET_HOST_SECRET: key.secret(), MARKET_RELAY_KEY: Keypair.random().publicKey(), MARKET_RELAY_URL: 'http://127.0.0.1:1', PORT: `${port}`, MARKET_HOST_MODEL: '' })
    await p.says(key.publicKey())
    p.child.kill('SIGTERM')
    expect(await p.ended).toBe(0)
  }, 30_000)
})
