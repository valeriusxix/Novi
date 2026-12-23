/**
 * Opens the site in a real browser, as it will be served, and has two jobs done
 * there: one that the demo hosts do, and one in words, which this browser posts
 * as a client, wins as a host, delivers and approves. Works on the market that
 * the setup script made, with an operator of its own. If e2e.ts ran before, it
 * also looks at the bid that was left out there. Pictures go to .market/e2e.
 *
 *   WEBDRIVER               the driver to start (default: chromedriver, as GitHub's machines have it)
 *   WEBDRIVER_CAPABILITIES  what to ask it for, as JSON (default: Chrome without a window)
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { envOr, MarketContract, rpcServer, TESTNET } from '@market/core'
import { ROOT, sleep, start, startMarket, stopAll, until } from './lib/processes.ts'
import { load, settingsOf } from './lib/state.ts'

const [OPERATOR, SITE, DRIVER] = [8787, 4173, 4460]
const OUT = `${ROOT}.market/e2e/`
const settings = settingsOf(load())
const vite = [process.execPath, 'node_modules/vite/bin/vite.js']

let closeBrowser: (() => Promise<unknown>) | undefined

/** The part of the WebDriver protocol this needs. */
async function openBrowser() {
  start('browser', [envOr('WEBDRIVER', `${envOr('CHROMEWEBDRIVER', '/usr/bin')}/chromedriver`), `--port=${DRIVER}`])
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${DRIVER}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(60_000) })
    const { value } = (await res.json()) as { value: T & { error?: string; message?: string } }
    if (value?.error) throw new Error(`browser: ${value.message}`)
    return value
  }
  const chrome = { browserName: 'chrome', 'goog:chromeOptions': { args: ['--headless=new', '--no-sandbox', '--window-size=1440,900', '--enable-unsafe-swiftshader'] } }
  const capabilities = { alwaysMatch: JSON.parse(envOr('WEBDRIVER_CAPABILITIES', JSON.stringify(chrome))) }
  const { sessionId } = await until('the browser', () => call<{ sessionId: string }>('POST', '/session', { capabilities }))
  const at = `/session/${sessionId}`
  closeBrowser = () => call('DELETE', at)
  await call('POST', `${at}/window/rect`, { width: 1440, height: 960 })
  return {
    go: (path: string) => call('POST', `${at}/url`, { url: `http://localhost:${SITE}/${path}` }),
    js: <T>(script: string) => call<T>('POST', `${at}/execute/sync`, { script, args: [] }),
    picture: async (name: string) => writeFileSync(`${OUT}site-${name}.png`, Buffer.from(await call<string>('GET', `${at}/screenshot`), 'base64')),
  }
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const env = {
    VITE_MARKET_CONTRACT: settings.operator.MARKET_CONTRACT,
    VITE_MARKET_OPERATOR_URL: `http://127.0.0.1:${OPERATOR}`,
    ...(TESTNET.rpcUrl.startsWith('http:') && { VITE_MARKET_RPC_URL: TESTNET.rpcUrl, VITE_MARKET_FRIENDBOT_URL: TESTNET.friendbotUrl, VITE_MARKET_BEACON: process.env.MARKET_BEACON! }),
  }
  execFileSync(vite[0], [vite[1], 'build', 'apps/site'], { cwd: ROOT, env: { ...process.env, ...env }, stdio: 'inherit' })
  start('site', [...vite, 'preview', 'apps/site', '--port', String(SITE), '--strictPort'], env)
  startMarket(settings, OPERATOR)
  await until('the site', () => fetch(`http://localhost:${SITE}`).then((r) => r.ok))
  await until('the operator', () => fetch(`http://127.0.0.1:${OPERATOR}/health`).then((r) => r.ok), 120)

  const page = await openBrowser()
  const read = () => page.js<string>('return document.body.innerText')
  /** Wait for something. If it does not come, say what the page has instead. */
  const wait = (what: string, there: () => Promise<boolean>, seconds: number) =>
    until(what, there, seconds).catch(async (e) => {
      await page.picture('failed')
      throw new Error(`${e.message}. The page says:\n${await read()}`)
    })
  const see = async (words: RegExp, seconds = 60) => {
    await wait(`"${words.source}" on the page`, async () => words.test(await read()), seconds)
    console.log(`  the page shows "${words.source}"`)
  }
  /** Press the button, link or choice with these words. */
  const press = async (words: string) => {
    const there = () => page.js<boolean>(`const x = [...document.querySelectorAll('main button, main a, main label')].find((x) => x.innerText.trim() === ${JSON.stringify(words)} && !x.disabled); x?.click(); return !!x`)
    await wait(`"${words}" to press`, there, 90)
  }
  /** Fill in the field with this label. */
  const fill = (label: string, value: string) =>
    page.js(`const field = [...document.querySelectorAll('.labelled')].find((x) => x.innerText.trim().startsWith(${JSON.stringify(label)})).querySelector('input, textarea')
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${JSON.stringify(value)})
      field.dispatchEvent(new Event('input', { bubbles: true }))`)
  /** Wait to be sent to the page of a new job, and return its address. */
  const atJob = () => until('the page of the job', async () => /#\/job\/\d+$/.exec(await page.js<string>('return location.href'))?.[0], 120)

  console.log('Post a job for the demo hosts')
  await page.go('#/post')
  await see(/Seal and post it/)
  await page.picture('post')
  await press('Seal and post it')
  const machines = await atJob()

  console.log('Post one in words')
  await page.go('#/post')
  await press('Something else')
  await fill('The job in full', 'Write one sentence about why the Moon has phases.')
  await fill('What everyone may know', 'One sentence about astronomy.')
  await press('Seal and post it')
  const inWords = await atJob()

  console.log('Bid for that one, as a host')
  await page.go('#/work')
  await fill('Your name as a host', 'Browser')
  await fill('What you work with', 'A keyboard')
  await press('Join as a host')
  await see(/You are[\s\S]*Browser/, 90)
  // The browser is the client of this job, and nobody bids for a job of their own. So as a client it steps back for a moment.
  const swap = (name: string) => page.js(`const k = Object.keys(localStorage).find((x) => x.startsWith('market/')); const v = JSON.parse(localStorage.getItem(k)); ${name}; localStorage.setItem(k, JSON.stringify(v))`)
  await swap('v.away = v.client; delete v.client')
  await page.go('')
  await page.go(inWords)
  await see(/Bid for this job/)
  await fill('Your price', '1.2')
  await fill('The time you need', '5')
  await press('Seal the bid')
  await see(/Your bid is in/, 90)

  console.log('Follow the first job')
  await swap('v.client = v.away; delete v.away')
  await page.go('')
  await page.go(machines)
  await see(/Bidding|bids? /)
  await sleep(2000)
  await page.picture('bidding')
  await see(/The result is in[\s\S]*"primes": 11078937/, 180)
  await sleep(2000)
  await page.picture('delivered')
  await press('Approve and pay ' + (await page.js<string>(`return [...document.querySelectorAll('button')].map((b) => b.innerText).find((t) => t.startsWith('Approve')).slice(16)`)))
  await see(/You approved this result[\s\S]*is paid, with 5 stars/, 120)

  console.log('Do the second one, and approve it')
  await swap('v.away = v.client; delete v.client')
  await page.go('')
  await page.go(inWords)
  await see(/You won. This is the job[\s\S]*why the Moon has phases/, 150)
  await page.picture('won')
  await fill('Your result', 'We see the half that the Sun lights from a new side each night.')
  await press('Deliver it')
  await see(/You delivered/, 90)
  await swap('v.client = v.away; delete v.away')
  await page.go('')
  await page.go(inWords)
  await see(/The result is in[\s\S]*from a new side each night/, 60)
  await press('Approve and pay 1.2 XLM')
  await see(/Approved and paid/, 90)

  const jobs = await new MarketContract(rpcServer(), settings.operator.MARKET_CONTRACT).recent(20)
  const odd = jobs.find((j) => j.bids.some((b) => b.unreadable))
  if (odd) {
    console.log('Look at a job with a bid that was left out')
    await page.go('')
    await page.go(`#/job/${odd.id}`)
    await see(/Left out: this page tried it too, and it does not open/)
  }

  console.log('Look at the market')
  await page.go('')
  await see(/Latest jobs[\s\S]*Approved and paid[\s\S]*Hosts/)
  await sleep(7000)
  await page.picture('market')
  console.log('The site works, from an empty browser to two jobs that are done and paid.')
}

try {
  await main()
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
} finally {
  await closeBrowser?.().catch(() => undefined) // or it stays behind when its driver stops
  stopAll()
}
process.exit()
