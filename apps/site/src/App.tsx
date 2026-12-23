import { useEffect, useState } from 'react'
import { AuctionPage } from './AuctionPage.tsx'
import { NAME, REPO } from './config.ts'
import { MarketPage } from './MarketPage.tsx'
import { ReceiptsPage } from './ReceiptsPage.tsx'
import { RentPage } from './RentPage.tsx'

/** `#/rent`, `#/auction/12`, and so on. Anything else that starts with # is a place on the market page. */
function useRoute(): string {
  const read = () => location.hash.replace(/^#/, '')
  const [route, setRoute] = useState(read)
  useEffect(() => {
    const follow = () => setRoute(read())
    addEventListener('hashchange', follow)
    return () => removeEventListener('hashchange', follow)
  }, [])
  const page = route.startsWith('/') ? route : '/'
  useEffect(() => {
    if (route.startsWith('/')) scrollTo(0, 0)
    else if (route) document.getElementById(route)?.scrollIntoView()
  }, [route])
  return page
}

const LINKS = [
  ['#auctions', 'Auctions'],
  ['#hosts', 'Hosts'],
  ['#how', 'How it works'],
  ['#/receipts', 'Check receipts'],
]

export function App() {
  const page = useRoute()
  const auction = page.match(/^\/auction\/(\d+)$/)?.[1]
  return (
    <>
      <header className="top">
        <a className="name" href="#/">
          <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
            <circle cx="10" cy="10" r="8" className="moon-dark" />
            <path d="M10 2a8 8 0 0 1 0 16 10 10 0 0 0 0-16z" className="moon-full" />
          </svg>
          {NAME}
        </a>
        <nav className="links">
          {LINKS.map(([href, text]) => (
            <a key={href} href={href}>
              {text}
            </a>
          ))}
        </nav>
        <a className="button small" href="#/rent">
          Rent compute
        </a>
        <details className="menu" key={page} onClick={(e) => (e.target as HTMLElement).tagName === 'A' && e.currentTarget.removeAttribute('open')}>
          <summary aria-label="Menu">
            <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
              <path d="M3 7h14M3 13h14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </summary>
          <nav>
            {LINKS.map(([href, text]) => (
              <a key={href} href={href}>
                {text}
              </a>
            ))}
          </nav>
        </details>
      </header>
      <main>
        {auction ? <AuctionPage key={auction} id={Number(auction)} /> : page === '/rent' ? <RentPage /> : page === '/receipts' ? <ReceiptsPage /> : <MarketPage />}
      </main>
      <footer>
        <p>Runs on Stellar testnet with play money. Hardware checks are mocked, and nothing here has been audited.</p>
        <a href={REPO} target="_blank" rel="noreferrer">
          Source code
        </a>
      </footer>
    </>
  )
}
