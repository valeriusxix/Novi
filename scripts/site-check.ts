/**
 * Opens the site in a real browser, as it will be served, and rents a job there:
 * the market page, an auction, the whole rental, and the check of its receipts.
 * Works on the market that the setup script made, with a relay of its own.
 * Pictures go to .market/e2e.
 *
 *   WEBDRIVER               the driver to start (default: chromedriver, as GitHub's machines have it)
 *   WEBDRIVER_CAPABILITIES  what to ask it for, as JSON (default: Chrome without a window)
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { envOr, TESTNET } from '../packages/core/src/index.ts'
import { ROOT, sleep, start, startScript, stopAll, until } from './lib/processes.ts'
import { load, serverSettings } from './lib/state.ts'

const [RELAY, SITE, DRIVER] = [8787, 4173, 4460]
const OUT = `${ROOT}.market/e2e/`
const settings = serverSettings(load())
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
  return {
    go: (path: string) => call('POST', `${at}/url`, { url: `http://localhost:${SITE}/${path}` }),
    js: <T>(script: string) => call<T>('POST', `${at}/execute/sync`, { script, args: [] }),
    picture: async (name: string) => writeFileSync(`${OUT}site-${name}.png`, Buffer.from(await call<string>('GET', `${at}/screenshot`), 'base64')),
  }
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const env = {
    VITE_MARKET_CONTRACT: settings.MARKET_CONTRACT,
    VITE_MARKET_RELAY_URL: `http://127.0.0.1:${RELAY}`,
    ...(TESTNET.rpcUrl.startsWith('http:') && { VITE_MARKET_RPC_URL: TESTNET.rpcUrl, VITE_MARKET_FRIENDBOT_URL: TESTNET.friendbotUrl, VITE_MARKET_BEACON: process.env.MARKET_BEACON! }),
  }
  execFileSync(vite[0], [vite[1], 'build', 'apps/site'], { cwd: ROOT, env: { ...process.env, ...env }, stdio: 'inherit' })
  start('site', [...vite, 'preview', 'apps/site', '--port', String(SITE), '--strictPort'], env)
  startScript('relay', 'apps/relay/src/serve.ts', { ...settings, PORT: String(RELAY) })
  await until('the site', () => fetch(`http://localhost:${SITE}`).then((r) => r.ok))
  await until('the hosts', async () => ((await (await fetch(`http://127.0.0.1:${RELAY}/info`)).json()) as { hostsOnline: number }).hostsOnline > 1, 120)

  const page = await openBrowser()
  /** Wait for words on the page. Fails with what is there instead. */
  const see = async (words: RegExp, seconds = 60) => {
    const read = () => page.js<string>('return document.body.innerText')
    await until(`"${words.source}" on the page`, async () => words.test(await read()), seconds).catch(async (e) => {
      await page.picture('failed')
      throw new Error(`${e.message}. The page says:\n${await read()}`)
    })
    console.log(`  the page shows "${words.source}"`)
  }
  const press = (words: string) => page.js(`[...document.querySelectorAll('button, a')].find((x) => x.innerText.trim() === ${JSON.stringify(words)}).click()`)

  console.log('Rent a job')
  await page.go('#/rent')
  await until('the form', () => page.js<boolean>(`return !document.querySelector('form button').disabled`))
  await press('Put it up for auction')
  await see(/5 sealed bids so far/, 90)
  await page.picture('bidding')
  await see(/Host \d won[\s\S]*Done/, 90)
  await sleep(2000)
  await page.picture('rented')
  console.log('Close, and check the receipts')
  await press('Close and check the receipts')
  await see(/Every receipt matches the chain/, 120)
  await press('See the receipts')
  await see(/Check receipts[\s\S]*Every receipt matches the chain/)
  await page.picture('receipts')

  console.log('Look at the market')
  await page.go('')
  await see(/Latest auctions[\s\S]*Paid for \d+ second/)
  await sleep(6000)
  await page.picture('market')
  const newest = await page.js<string>(`return document.querySelector('#auctions tbody a').getAttribute('href')`)
  await page.go(newest)
  await see(/Every transaction[\s\S]*wins, and the contract checks the proof[\s\S]*is paid/, 90)
  await page.picture('auction')
  console.log('The site works, from an empty wallet to checked receipts.')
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
