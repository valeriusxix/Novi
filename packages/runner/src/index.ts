import { fork, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { workProblem, type Work } from '@market/core'

const WORKER = fileURLToPath(new URL('./worker.mjs', import.meta.url))

/**
 * What the process gets to see of our environment: enough to run and to
 * download a model, and nothing else. The rest can hold secrets, such as the
 * host's signing key.
 */
const PASSED_ON = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'USERPROFILE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY',
]

export interface RunOptions {
  /** Hugging Face model id for `generate`. */
  model?: string
  /** Stops the work. */
  signal?: AbortSignal
}

/** Do some work and return what comes out. Everything but `custom`, which is for a person or an agent. */
export function runWork(work: Work, { model, signal }: RunOptions = {}): Promise<unknown> {
  const problem = workProblem(work) ?? (work.kind === 'generate' && !model ? 'there is no model for this' : null)
  if (problem) return Promise.reject(new Error(problem))
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child: ChildProcess = fork(WORKER, [], {
      // A model needs room of its own; the other kinds need next to none.
      execArgv: work.kind === 'generate' ? [] : ['--max-old-space-size=256'],
      env: Object.fromEntries(PASSED_ON.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    const stop = () => {
      child.kill('SIGKILL')
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', stop, { once: true })
    child.on('message', (m: { ok: boolean; output?: unknown; error?: string }) => (m.ok ? resolve(m.output) : reject(new Error(m.error ?? 'the work failed'))))
    child.on('error', reject)
    // 'close' and not 'exit': only by then has everything the process sent been read. After a message this has no effect.
    child.on('close', (code, by) => {
      signal?.removeEventListener('abort', stop)
      reject(new Error(`the work ended without a result (${by ?? `code ${code}`})`))
    })
    // If the process dies first, sending fails, and 'close' says what happened.
    child.send({ work, model }, () => undefined)
  })
}

/** Load a model once (it is downloaded the first time), so that no job has to wait for it. */
export async function loadModel(model: string): Promise<void> {
  await runWork({ kind: 'generate', prompt: 'Hi', maxTokens: 1 }, { model })
}
