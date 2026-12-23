import { createHash } from 'node:crypto'

/**
 * Does one piece of work in a process of its own, so that it can be stopped at
 * any moment and nothing it does (memory, native code, a crash) reaches the
 * program that started it. Plain JavaScript, so that it starts without tsx.
 */

/** Long loops stop to breathe this often, so a runner whose parent is gone notices and ends. */
const breathe = () => new Promise((r) => setImmediate(r))

/** Odd numbers looked at in one go. One byte each, so this much memory whatever `n` is. */
const SEGMENT = 1 << 18

/**
 * How many primes there are up to n. A sieve of Eratosthenes over odd numbers
 * only, one segment at a time: sieving all of a large n at once would take a
 * byte for every number.
 */
async function primes(n) {
  if (n < 2) return { n, primes: 0 }
  let count = 1 // 2 is the only even prime
  const root = Math.floor(Math.sqrt(n))
  const small = new Uint8Array(root + 1)
  const steps = [] // odd primes up to the root of n, each with the odd multiple it goes on from
  for (let p = 3; p <= root; p += 2) {
    if (small[p]) continue
    steps.push({ p, next: p * p })
    for (let m = p * p; m <= root; m += 2 * p) small[m] = 1
  }
  const composite = new Uint8Array(SEGMENT)
  for (let low = 3; low <= n; low += 2 * SEGMENT) {
    composite.fill(0)
    const size = Math.min(SEGMENT, Math.floor((n - low) / 2) + 1) // slot i is the number low + 2i
    for (const s of steps) {
      let i = (s.next - low) / 2
      for (; i < size; i += s.p) composite[i] = 1
      s.next = low + 2 * i
    }
    for (let i = 0; i < size; i++) if (!composite[i]) count++
    await breathe()
  }
  return { n, primes: count }
}

async function hashChain(input, rounds) {
  let h = Buffer.from(input, 'utf8')
  for (let i = 1; i <= rounds; i++) {
    h = createHash('sha256').update(h).digest()
    if (i % 500_000 === 0) await breathe()
  }
  return { rounds, digest: h.toString('hex') }
}

async function generate(prompt, maxTokens, model) {
  // The model library is optional and only loaded for these jobs (see "Text generation" in docs/running.md).
  const { pipeline, env } = await import('@huggingface/transformers')
  env.allowLocalModels = false
  const gen = await pipeline('text-generation', model, { dtype: 'q8' })
  // Without the prompt, which the client knows: with a long one the result might not fit in the market.
  const out = await gen(prompt, { max_new_tokens: maxTokens, do_sample: false, return_full_text: false })
  const text = Array.isArray(out) ? out[0].generated_text : String(out)
  return { model, text: fitting(typeof text === 'string' ? text : JSON.stringify(text)) }
}

/** The most text that goes into a result: the market passes on about 8 KB. */
const TEXT_BYTES = 7500

function fitting(text) {
  let end = text.length
  while (Buffer.byteLength(JSON.stringify(text.slice(0, end))) > TEXT_BYTES) end = Math.floor(end * 0.95)
  return text.slice(0, end)
}

process.once('disconnect', () => process.exit(1)) // the parent is gone, so nobody is waiting

process.once('message', async ({ work, model }) => {
  try {
    let output
    if (work.kind === 'primes') output = await primes(work.n)
    else if (work.kind === 'hash') output = await hashChain(work.input, work.rounds)
    else if (work.kind === 'generate') output = await generate(work.prompt, work.maxTokens, model)
    else throw new Error(`this kind of work is not for a machine: ${work.kind}`)
    process.send({ ok: true, output }, () => process.exit(0))
  } catch (e) {
    process.send({ ok: false, error: e instanceof Error ? e.message : String(e) }, () => process.exit(0))
  }
})
