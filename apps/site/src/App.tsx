import { useEffect, useState } from 'react'
import { NAME, REPO } from './config.ts'
import { JobPage } from './JobPage.tsx'
import { MarketPage } from './MarketPage.tsx'
import { PostPage } from './PostPage.tsx'
import { WorkPage } from './WorkPage.tsx'

/** `#/post`, `#/job/12`, and so on. Anything else that starts with # is a place on the market page. */
function useRoute(): string {
  const read = () => location.hash.replace(/^#/, '')
  const [route, setRoute] = useState(read)
  useEffect(() => {
    const follow = () => setRoute(read())
    addEventListener('hashchange', follow)
    return () => removeEventListener('hashchange', follow)
  }, [])
  useEffect(() => {
    if (route.startsWith('/')) scrollTo(0, 0)
    else if (route) document.getElementById(route)?.scrollIntoView()
  }, [route])
  return route.startsWith('/') ? route : '/'
}

const LINKS = [
  ['#jobs', 'Jobs'],
  ['#hosts', 'Hosts'],
  ['#how', 'How it works'],
  ['#/work', 'Bid for work'],
]

export function App() {
  const page = useRoute()
  const job = page.match(/^\/job\/(\d+)$/)?.[1]
  const links = LINKS.map(([href, text]) => (
    <a key={href} href={href}>
      {text}
    </a>
  ))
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
        <nav className="links">{links}</nav>
        <a className="button small" href="#/post">
          Post a job
        </a>
        <details className="menu" key={page} onClick={(e) => (e.target as HTMLElement).tagName === 'A' && e.currentTarget.removeAttribute('open')}>
          <summary aria-label="Menu">
            <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
              <path d="M3 7h14M3 13h14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </summary>
          <nav>{links}</nav>
        </details>
      </header>
      <main>{job ? <JobPage key={job} id={Number(job)} /> : page === '/post' ? <PostPage /> : page === '/work' ? <WorkPage /> : <MarketPage />}</main>
      <footer>
        <p>Runs on Stellar testnet with play money. The judge and the hardware checks are stand-ins, and nothing here has been audited.</p>
        <a href={REPO} target="_blank" rel="noreferrer">
          Source code
        </a>
      </footer>
    </>
  )
}
