import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { Keypair } from '@stellar/stellar-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AUTH_HEADER, jobHash, signRequest, type JobSpec } from '../../../packages/core/src/index.ts'
import { keepAnnounced } from './announce.ts'
import { Host, HostError, type HostJob, type HostOptions } from './host.ts'
import { hostHttp } from './http.ts'

/** Review 4, findings 3 and 8: what a job can do to the host it runs on, and how much a host keeps. */

const HASH = 'ab'.repeat(32)
const LONG: JobSpec = { kind: 'hash', input: 'x', rounds: 2_000_000_000 }
const SALT = '5a'.repeat(32)
const hosts: Host[] = []
const newHost = (opts: Partial<HostOptions> = {}) => {
  const host = new Host({ key: Keypair.random(), ...opts })
  hosts.push(host)
  return host
}
afterEach(() => hosts.splice(0).forEach((h) => h.close()))

const ended = (job: HostJob) => vi.waitFor(() => expect(job.state).not.toBe('running'), { timeout: 10_000, interval: 10 })

describe('jobs', () => {
  it('counts primes right at every size, a piece at a time', async () => {
    const host = newHost({ maxJobs: 20 })
    // 524,289 and its neighbours are where the first piece ends.
    const known = [[2, 1], [3, 2], [4, 2], [9, 4], [10, 4], [100, 25], [524_287, 43_390], [524_288, 43_390], [524_290, 43_390], [524_309, 43_391], [1_000_000, 78_498], [200_000_000, 11_078_937]]
    const jobs = known.map(([n]) => host.start(`p${n}`, { kind: 'primes', n }, HASH, 60))
    await Promise.all(jobs.map(ended))
    expect(jobs.map((j) => j.output)).toEqual(known.map(([n, primes]) => ({ n, primes })))
  }, 20_000)

  it('runs only so many jobs at once', async () => {
    const host = newHost({ maxJobs: 2 })
    host.start('a', LONG, HASH, 60)
    const b = host.start('b', LONG, HASH, 60)
    expect(() => host.start('c', LONG, HASH, 60)).toThrow(expect.objectContaining({ status: 503 }))
    b.worker!.kill('SIGKILL')
    await ended(b)
    expect(b.error).toMatch(/SIGKILL/)
    expect(host.start('c', LONG, HASH, 60).state).toBe('running')
  })

  it.runIf(process.platform === 'linux')('a job cannot see the host\'s secrets', async () => {
    process.env.MARKET_HOST_SECRET = 'S-very-secret'
    process.env.SOME_API_KEY = 'also-secret'
    try {
      const job = newHost().start('env', LONG, HASH, 60)
      const env = await vi.waitFor(() => {
        const text = readFileSync(`/proc/${job.worker!.pid}/environ`, 'utf8')
        expect(text).toContain('NODE_CHANNEL_FD=') // the new program is running, not yet a copy of this one
        return text
      })
      expect(env).toContain('PATH=')
      expect(env).not.toContain('secret')
    } finally {
      delete process.env.MARKET_HOST_SECRET
      delete process.env.SOME_API_KEY
    }
  })

  it('refuses a generate job right away when there is no model for it', async () => {
    const host = newHost()
    expect(host.kinds).toEqual(['primes', 'hash'])
    expect(() => host.start('g', { kind: 'generate', prompt: 'Hi', maxTokens: 1 }, HASH, 1)).toThrow(expect.objectContaining({ status: 400 }))
    expect(newHost({ model: 'some/model' }).kinds).toContain('generate')
  })

  it('forgets jobs that ended long ago', async () => {
    let now = 1_000_000
    const host = newHost({ now: () => now })
    for (const id of ['a', 'b']) {
      const job = host.start(id, { kind: 'primes', n: 10 }, HASH, 60)
      await ended(job)
    }
    expect(host.jobCount).toBe(2)
    now += 59 * 60_000
    host.start('c', LONG, HASH, 3600 * 5)
    expect(host.get('a').state).toBe('done') // the relay may have been away for a while
    now += 2 * 60_000
    host.start('d', LONG, HASH, 60)
    expect(() => host.get('a')).toThrow(/unknown job/)
    expect(host.get('c').state).toBe('running')
    expect(host.jobCount).toBe(2)
  })
})

describe('requests', () => {
  it('answers with a status the relay can act on, and nothing internal', async () => {
    const relay = Keypair.random()
    const host = newHost({ maxJobs: 1 })
    const claimed: [number, string][] = []
    const claim = async (auction: number, hash: string) => {
      if (auction !== 7) throw new HostError(403, 'this host has not won that auction')
      claimed.push([auction, hash])
    }
    const server = hostHttp(host, relay.publicKey(), { hint: () => undefined, ranFor: async () => undefined, claim })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const call = async (method: string, path: string, data?: unknown) => {
      const body = data === undefined ? '' : typeof data === 'string' ? data : JSON.stringify(data)
      const headers = { [AUTH_HEADER]: signRequest(relay, host.key.publicKey(), method, path, body) }
      const res = await fetch(`${url}${path}`, { method, headers, body: method === 'GET' ? undefined : body })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }
    try {
      expect(await call('GET', '/jobs/gone')).toEqual({ status: 404, body: { error: 'unknown job' } }) // the relay ends the job on this
      expect(await call('POST', '/jobs/gone/pay', { paidSeconds: 2 })).toMatchObject({ status: 404 })
      expect(await call('POST', '/jobs', '{"jobId":')).toMatchObject({ status: 400 })
      expect(await call('POST', '/jobs', '7')).toMatchObject({ status: 400 })
      expect(await call('POST', '/jobs', { jobId: 'a', auction: 7, spec: { kind: 'shell' }, salt: SALT, paidSeconds: 1 })).toMatchObject({ status: 400 })
      expect(await call('POST', '/jobs', { jobId: 'a', auction: 6, spec: LONG, salt: SALT, paidSeconds: 60 })).toMatchObject({ status: 403 })
      expect(await call('GET', '/other')).toMatchObject({ status: 405 }) // not a 404: no job was lost
      expect(await call('POST', '/jobs', { jobId: 'a', auction: 7, spec: LONG, salt: SALT, paidSeconds: 60 })).toMatchObject({ status: 200, body: { state: 'running' } })
      expect(claimed.at(-1)).toEqual([7, jobHash(LONG, SALT)])
      expect(await call('POST', '/jobs', { jobId: 'b', auction: 7, spec: LONG, salt: SALT, paidSeconds: 60 })).toMatchObject({ status: 503 })

      const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(host, 'get').mockImplementation(() => {
        throw new Error('ENOENT /home/someone/private/path')
      })
      expect(await call('GET', '/jobs/a')).toEqual({ status: 500, body: { error: 'internal error' } })
      expect(quiet).toHaveBeenCalled() // the details are in the log
      quiet.mockRestore()
    } finally {
      server.close()
    }
  })
})

describe('announcing', () => {
  it('repeats itself, so a relay that restarted finds the host again', async () => {
    const answers = ['host 0', new Error('relay down'), 'host 0', 'host 0']
    const lines: string[] = []
    let calls = 0
    const stop = keepAnnounced(
      async () => {
        const a = answers[Math.min(calls++, answers.length - 1)]
        if (a instanceof Error) throw a
        return a
      },
      { everyMs: 5, log: (m) => lines.push(m), error: (m) => lines.push(m) },
    )
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(6), { timeout: 5000 })
    stop()
    const after = calls
    await new Promise((r) => setTimeout(r, 40))
    expect(calls).toBeLessThanOrEqual(after + 1)
    // One line when it works, one when it stops working, one when it works again.
    expect(lines).toEqual(['announced to the relay: host 0', 'could not announce to the relay (relay down), trying again', 'announced to the relay: host 0'])
  })
})
