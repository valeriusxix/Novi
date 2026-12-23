import { fork, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Keypair } from '@stellar/stellar-sdk'
import { hostResultDigest, resultHash, validateJob, type JobSpec } from '../../../packages/core/src/index.ts'

/**
 * A compute host. It knows nothing about who rents it: jobs arrive from
 * the relay, and each job runs (in its own process) only while the relay keeps
 * extending its paid time. If no payment arrives within the grace period after
 * paid time ends, the job's process is killed.
 */
export interface HostJob {
  jobId: string
  /** Salted, as in the job's auction. */
  jobHash: string
  startedAt: number
  endedAt?: number
  paidSeconds: number
  state: 'running' | 'done' | 'stopped' | 'failed'
  output?: unknown
  resultHash?: string
  sig?: string
  error?: string
  worker?: ChildProcess
  onEnd?: (job: HostJob) => void
}

export interface HostOptions {
  key: Keypair
  graceMs?: number
  /** Hugging Face model id for `generate` jobs. Without one they are refused. */
  model?: string
  /** Jobs that may run at once. Default 4. */
  maxJobs?: number
  now?: () => number
}

/** Something the relay asked for that the host will not do. `status` is the HTTP status that says so. */
export class HostError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The relay picks results up within seconds. They are kept for longer in case it is restarting. */
const KEEP_ENDED_MS = 60 * 60_000
/** Most ended jobs kept, whatever their age. */
const KEEP_ENDED_JOBS = 1000

const WORKER = fileURLToPath(new URL('./worker.mjs', import.meta.url))

/**
 * What a job's process gets to see of the host's environment: enough to run
 * and to download a model, and nothing else. The rest can hold secrets (the
 * host's signing key is one).
 */
const RUNNER_ENV = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'USERPROFILE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY',
]

/** Start the job runner in its own process, with no loader flags from the parent. */
function runner(spec: JobSpec, model?: string): ChildProcess {
  const child = fork(WORKER, [], {
    // A model needs room of its own; the other kinds need next to none.
    execArgv: spec.kind === 'generate' ? [] : ['--max-old-space-size=256'],
    env: Object.fromEntries(RUNNER_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  // If the process dies first, sending fails. Its 'close' or 'error' event says what happened.
  child.send({ spec, model }, () => undefined)
  return child
}

export class Host {
  readonly key: Keypair
  readonly graceMs: number
  readonly maxJobs: number
  /** Runs `generate` jobs. Undefined if this host has no model, or could not load it. */
  model?: string
  private jobs = new Map<string, HostJob>()
  private now: () => number
  private timer: NodeJS.Timeout

  constructor(opts: HostOptions) {
    this.key = opts.key
    this.graceMs = opts.graceMs ?? 2000
    this.model = opts.model || undefined
    this.maxJobs = opts.maxJobs ?? 4
    this.now = opts.now ?? Date.now
    this.timer = setInterval(() => this.enforce(), 100)
    this.timer.unref()
  }

  /** The job kinds this host runs. */
  get kinds(): JobSpec['kind'][] {
    return this.model ? ['primes', 'hash', 'generate'] : ['primes', 'hash']
  }

  start(jobId: string, spec: JobSpec, jobHash: string, paidSeconds: number, onEnd?: (job: HostJob) => void): HostJob {
    const err = validateJob(spec)
    if (err) throw new HostError(400, err)
    if (this.jobs.has(jobId)) throw new HostError(409, 'job already exists')
    if (!Number.isInteger(paidSeconds) || paidSeconds < 1) throw new HostError(400, 'first second must be paid before a job starts')
    if (!this.kinds.includes(spec.kind)) throw new HostError(400, `this host does not run ${spec.kind} jobs`)
    if (this.running >= this.maxJobs) throw new HostError(503, 'this host is busy with other jobs')
    this.forgetOld()
    const job: HostJob = { jobId, jobHash, startedAt: this.now(), paidSeconds, state: 'running', onEnd }
    const worker = runner(spec, this.model)
    job.worker = worker
    const fail = (error: string) => {
      if (job.state === 'running') this.end(job, 'failed', error)
    }
    worker.on('message', (msg: { ok: boolean; output?: unknown; error?: string }) => {
      if (job.state !== 'running') return
      if (!msg.ok) return fail(msg.error ?? 'the job failed')
      job.output = msg.output
      job.resultHash = resultHash(msg.output)
      job.sig = Buffer.from(this.key.sign(hostResultDigest(jobId, jobHash, job.resultHash))).toString('base64')
      this.end(job, 'done')
    })
    // 'close' and not 'exit': only by then has everything the process sent been read.
    worker.on('close', (code, signal) => fail(`job runner ended (${signal ?? `code ${code}`})`))
    worker.on('error', (e) => fail(e.message))
    this.jobs.set(jobId, job)
    return job
  }

  private end(job: HostJob, state: 'done' | 'stopped' | 'failed', error?: string): void {
    job.state = state
    job.error = error
    job.endedAt = this.now()
    job.worker = undefined
    job.onEnd?.(job)
  }

  /** Jobs running right now. */
  get running(): number {
    let n = 0
    for (const job of this.jobs.values()) if (job.state === 'running') n++
    return n
  }

  /** Drop ended jobs that are old, and the oldest ones if there are too many. Jobs are stored in the order they started. */
  private forgetOld(): void {
    const ended = [...this.jobs.values()].filter((j) => j.endedAt !== undefined)
    ended.forEach((job, i) => {
      if (this.now() - job.endedAt! >= KEEP_ENDED_MS || i < ended.length - KEEP_ENDED_JOBS) this.jobs.delete(job.jobId)
    })
  }

  /**
   * Load the model once (downloads it on first use) so paid seconds go to
   * work, not downloads. If that fails, the host takes no `generate` jobs.
   */
  async prewarm(): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        const w = runner({ kind: 'generate', prompt: 'Hi', maxTokens: 1 }, this.model)
        w.once('message', (m: { ok: boolean; error?: string }) => (m.ok ? resolve() : reject(new Error(m.error))))
        w.once('close', (code, signal) => reject(new Error(`model runner ended (${signal ?? `code ${code}`})`))) // no effect after a message
        w.once('error', reject)
      })
    } catch (e) {
      this.model = undefined
      throw e
    }
  }

  /**
   * The relay calls this after each accepted voucher. Paid seconds only go
   * up, and only while the job runs: a job that already ended keeps its
   * paidSeconds, which tells the relay the new second was not used.
   */
  pay(jobId: string, paidSeconds: number): HostJob {
    const job = this.get(jobId)
    if (job.state === 'running' && Number.isInteger(paidSeconds) && paidSeconds > job.paidSeconds) job.paidSeconds = paidSeconds
    return job
  }

  get(jobId: string): HostJob {
    const job = this.jobs.get(jobId)
    if (!job) throw new HostError(404, 'unknown job')
    return job
  }

  /** Paid time left in ms (negative once it has run out). */
  paidLeftMs(job: HostJob): number {
    return job.startedAt + job.paidSeconds * 1000 - this.now()
  }

  private enforce(): void {
    for (const job of this.jobs.values()) {
      if (job.state !== 'running' || this.paidLeftMs(job) >= -this.graceMs) continue
      job.worker?.kill('SIGKILL')
      this.end(job, 'stopped', 'payment stopped')
    }
  }

  view(job: HostJob) {
    return {
      jobId: job.jobId,
      state: job.state,
      paidSeconds: job.paidSeconds,
      paidLeftMs: this.paidLeftMs(job),
      runMs: (job.endedAt ?? this.now()) - job.startedAt,
      output: job.output,
      resultHash: job.resultHash,
      sig: job.sig,
      error: job.error,
    }
  }

  /** Jobs the host remembers (for tests and operators). */
  get jobCount(): number {
    return this.jobs.size
  }

  /** Stop every job. */
  close(): void {
    clearInterval(this.timer)
    for (const job of this.jobs.values()) job.worker?.kill('SIGKILL')
  }
}
