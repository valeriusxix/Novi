/**
 * Puts the public testnet demo online: gives the market that `testnet:setup`
 * just made to three services of a Railway project, which all deploy this
 * repository: its operator, its judge and the demo hosts. Each gets its own
 * keys and not the others'. Run by the Go live workflow.
 *
 *   RAILWAY_TOKEN       a project token of that project
 *   GITHUB_REPOSITORY   owner/name of this repository, as GitHub Actions sets it
 *
 * The project needs one service to begin with, and this makes what is missing. If Railway took the
 * repository apart when it was imported, into a service for each package, it uses those by their names.
 * With --check it only looks whether the project is ready, and changes nothing.
 * Testnet keys only. They go to Railway's variables and nowhere else, and none is printed.
 */
import { readFileSync } from 'node:fs'
import { requireEnv } from '@market/core'
import { PROGRAMS, ROOT, sleep, until } from './lib/processes.ts'
import { load, settingsOf } from './lib/state.ts'

const token = requireEnv('RAILWAY_TOKEN')
const repo = requireEnv('GITHUB_REPOSITORY')

/** Railway's public GraphQL API, authorised by the project token. */
async function api<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch('https://backboard.railway.com/graphql/v2', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'project-access-token': token },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(60_000),
  })
  const { data, errors } = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] }
  if (!data || errors?.length) throw new Error(`Railway: ${errors?.map((e) => e.message).join('; ') ?? `status ${res.status}`}`)
  return data
}

type Program = keyof typeof PROGRAMS
interface Service {
  id: string
  name: string
  createdAt: string
  serviceInstances: { edges: { node: { environmentId: string; source: { repo?: string } | null } }[] }
}

const { projectToken } = await api<{ projectToken: { project: { id: string; name: string }; environment: { id: string; name: string } } }>(
  'query { projectToken { project { id name } environment { id name } } }',
)
const [projectId, environmentId] = [projectToken.project.id, projectToken.environment.id]

/** The services that are in this environment, oldest first. One that was taken out of it is still listed, without an instance. */
async function listServices(): Promise<Service[]> {
  const { project } = await api<{ project: { services: { edges: { node: Service }[] } } }>(
    'query($id: String!) { project(id: $id) { services { edges { node { id name createdAt serviceInstances { edges { node { environmentId source { repo } } } } } } } } }',
    { id: projectId },
  )
  return project.services.edges
    .map((e) => e.node)
    .filter((s) => s.serviceInstances.edges.some(({ node }) => node.environmentId === environmentId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

const programs = Object.keys(PROGRAMS) as Program[]
const NAMES: Record<Program, RegExp> = { operator: /operator/i, judge: /judge/i, hosts: /hosts?$/i }

/** Which service runs what: by its name if that says so, and else the oldest is the first one without a service. */
function placesOf(services: Service[]): Partial<Record<Program, string>> {
  const place: Partial<Record<Program, string>> = {}
  const others = services.filter((s) => {
    const name = programs.find((p) => !place[p] && NAMES[p].test(s.name))
    if (name) place[name] = s.id
    return !name
  })
  for (const s of others) {
    const name = programs.find((p) => !place[p])
    if (!name) throw new Error(`${s.name} is one service too many. Take it out of the project.`)
    place[name] = s.id
  }
  return place
}

const all = await listServices()
console.log(`Project ${projectToken.project.name}, ${projectToken.environment.name}. Services: ${all.map((s) => s.name).join(', ') || 'none'}`)
if (!all.length) throw new Error('There is no service in this project yet. If Railway shows changes that wait to be applied, press Deploy there first.')
// The token opens one project. If anything else runs there it could be somebody else's, so touch nothing.
const stranger = all.find((s) => !s.serviceInstances.edges.some(({ node }) => node.environmentId === environmentId && node.source?.repo?.toLowerCase() === repo.toLowerCase()))
if (stranger) throw new Error(`This needs a Railway project of its own, with nothing in it but services that deploy ${repo}, and ${stranger.name} does not.`)
// Railway makes a service of the site too when it takes the repository apart. The site is hosted elsewhere.
const isSite = (s: Service) => /site$/i.test(s.name)
if (all.some(isSite)) console.log('The service for the site is not needed here, and is left alone. You can delete it.')

const place = placesOf(all.filter((s) => !isSite(s)))
for (const name of programs) console.log(`  ${name}: ${all.find((s) => s.id === place[name])?.name ?? 'will be added'}`)
if (process.argv.includes('--check')) process.exit(0)

const settings = settingsOf(load())
for (const name of programs.filter((p) => !place[p])) {
  try {
    const { serviceCreate } = await api<{ serviceCreate: { id: string } }>('mutation($input: ServiceCreateInput!) { serviceCreate(input: $input) { id } }', {
      input: { projectId, environmentId, name, source: { repo }, branch: 'main', variables: { ...settings[name], MARKET_PROGRAM: name } },
    })
    place[name] = serviceCreate.id
    console.log(`Added a service for the ${name}`)
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : e}\nThis token may not add a service. Add one named ${name} by hand (Create > GitHub Repo > ${repo}), and start this again.`)
  }
}

// What Railway worked out for a package by itself wins over railway.json, so each service is told the same as that file says.
const { buildCommand, watchPatterns } = (JSON.parse(readFileSync(`${ROOT}railway.json`, 'utf8')) as { build: { buildCommand: string; watchPatterns: string[] } }).build
const inEnvironment = (name: Program) => ({ serviceId: place[name]!, environmentId })
for (const name of programs) {
  await api('mutation($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input) }', {
    ...inEnvironment(name),
    input: { startCommand: 'npm start', buildCommand, watchPatterns, ...(name === 'operator' && { healthcheckPath: '/health', healthcheckTimeout: 120 }) },
  })
  // All of its variables are replaced, so that no key of an earlier market stays behind.
  await api('mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }', {
    input: { projectId, ...inEnvironment(name), replace: true, skipDeploys: true, variables: { ...settings[name], MARKET_PROGRAM: name, RAILWAY_DEPLOYMENT_DRAINING_SECONDS: '60' } },
  })
}

// Only the operator is there for others to call.
const at = { projectId, ...inEnvironment('operator') }
const { domains } = await api<{ domains: { serviceDomains: { domain: string }[] } }>(
  'query($projectId: String!, $environmentId: String!, $serviceId: String!) { domains(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) { serviceDomains { domain } } }',
  at,
)
const domain =
  domains.serviceDomains[0]?.domain ??
  (await api<{ serviceDomainCreate: { domain: string } }>('mutation($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }', { input: inEnvironment('operator') }))
    .serviceDomainCreate.domain

const deploys = await Promise.all(
  programs.map(async (name) => {
    const { serviceInstanceDeployV2: id } = await api<{ serviceInstanceDeployV2: string }>(
      'mutation($serviceId: String!, $environmentId: String!, $commitSha: String) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }',
      { ...inEnvironment(name), commitSha: process.env.GITHUB_SHA },
    )
    return { name, id }
  }),
)
console.log(`Started all three, with the operator at https://${domain}`)

const statusOf = async (id: string) => (await api<{ deployment: { status: string } }>('query($id: String!) { deployment(id: $id) { status } }', { id })).deployment.status

/** Stop, with the end of what Railway has of a service. The programs print no keys. */
async function failed(name: Program, id: string, status: string): Promise<never> {
  for (const log of ['buildLogs', 'deploymentLogs']) {
    const data = await api<Record<string, { message: string }[]>>(`query($id: String!) { ${log}(deploymentId: $id, limit: 200) { message } }`, { id }).catch(() => undefined)
    console.log(`--- ${name}, ${log}\n${data?.[log].slice(-30).map((l) => l.message).join('\n') ?? 'none'}`)
  }
  throw new Error(`the ${name} did not start: Railway says ${status}`)
}

for (const { name, id } of deploys) {
  const status = await until(
    `the ${name}`,
    async () => {
      const now = await statusOf(id)
      return ['SUCCESS', 'FAILED', 'CRASHED', 'REMOVED', 'SKIPPED'].includes(now) && now
    },
    900,
    5,
  )
  if (status !== 'SUCCESS') await failed(name, id, status)
  console.log(`  ${name}: running`)
}
await until(
  'an answer from the operator',
  async () => {
    const res = await fetch(`https://${domain}/info`, { signal: AbortSignal.timeout(10_000) })
    return ((await res.json()) as { market?: string }).market === settings.operator.MARKET_CONTRACT
  },
  120,
)
// The judge and the hosts have no health check: see that they did not stop again right after they started.
for (const { name, id } of deploys) {
  const status = await statusOf(id)
  if (status !== 'SUCCESS') await failed(name, id, status)
}
console.log(`
The market is up. For the site (apps/site/src/config.ts, and connect-src in vercel.json):

  market contract  ${settings.operator.MARKET_CONTRACT}
  operator         https://${domain}

The admin still has to accept the market: call accept_admin on it with that account (the setup step says how).`)
