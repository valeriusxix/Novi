import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('../../', import.meta.url))

const children: ChildProcess[] = []

/** Start a program from this repository, with its output on ours, each line marked with its name. */
export function start(name: string, command: string[], env: Record<string, string> = {}): ChildProcess {
  const child = spawn(command[0], command.slice(1), { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (d: Buffer) => {
      for (const line of d.toString().split('\n')) if (line) console.log(`    [${name}] ${line}`)
    })
  }
  children.push(child)
  return child
}

/** What each program of a market runs. On a server, scripts/start.ts starts one of them. */
export const PROGRAMS = { operator: 'apps/operator/src/main.ts', judge: 'apps/judge/src/main.ts', hosts: 'apps/host/src/demo.ts' } as const

export const startScript = (name: string, file: string, env?: Record<string, string>) => start(name, [process.execPath, '--import', 'tsx', file], env)

/** Start a market's operator, judge and demo hosts, each with its own settings and not the others'. */
export function startMarket(settings: Record<keyof typeof PROGRAMS, Record<string, string>>, port: number, over: Partial<Record<keyof typeof PROGRAMS, Record<string, string>>> = {}): void {
  for (const name of ['operator', 'judge', 'hosts'] as const) startScript(name, PROGRAMS[name], { ...settings[name], ...(name === 'operator' && { PORT: String(port) }), ...over[name] })
}

export function stopAll(): void {
  for (const c of children) c.kill()
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Try until `fn` returns something, or give up. */
export async function until<T>(what: string, fn: () => Promise<T | undefined | false>, seconds = 60, every = 0.5): Promise<T> {
  const giveUpAt = Date.now() + seconds * 1000
  for (;;) {
    const value = await fn().catch(() => undefined)
    if (value) return value
    if (Date.now() > giveUpAt) throw new Error(`${what}: nothing after ${seconds} seconds`)
    await sleep(every * 1000)
  }
}
