/**
 * Puts the public testnet demo online: gives the market that `testnet:setup`
 * just made to three services of a Railway project, which all deploy this
 * repository: its operator, its judge and the demo hosts. Each gets its own
 * keys and not the others'. Run by the Go live workflow.
 *
 *   RAILWAY_TOKEN       a project token of that project
 *   GITHUB_REPOSITORY   owner/name of this repository, as GitHub Actions sets it
 *
 * The project needs one service to begin with, and this makes the other two.
 * Testnet keys only. They go to Railway's variables and nowhere else, and none is printed.
 */
import { requireEnv } from '@market/core'
import { PROGRAMS, sleep, until } from './lib/processes.ts'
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

const settings = settingsOf(load())

const { projectToken } = await api<{ projectToken: { project: { id: string; name: string }; environment: { id: string; name: string } } }>(
  'query { projectToken { project { id name } environment { id name } } }',
)
const [projectId, environmentId] = [projectToken.project.id, projectToken.environment.id]

/** The services of the project, oldest first: that is how a later run knows which is which. */
async function listServices(): Promise<Service[]> {
  const { project } = await api<{ project: { services: { edges: { node: Service }[] } } }>(
    'query($id: String!) { project(id: $id) { services { edges { node { id name createdAt serviceInstances { edges { node { environmentId source { repo } } } } } } } } }',
    { id: projectId },
  )
  return project.services.edges.map((e) => e.node).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

const services = await listServices()
console.log(`Project ${projectToken.project.name}, ${projectToken.environment.name}. Services: ${services.map((s) => s.name).join(', ') || 'none'}`)
// The token opens one project. If anything else runs there it could be somebody else's, so touch nothing.
const ours = (s: Service) => s.serviceInstances.edges.some(({ node }) => node.environmentId === environmentId && node.source?.repo?.toLowerCase() === repo.toLowerCase())
if (services.length < 1 || services.length > 3 || !services.every(ours)) throw new Error(`This needs a Railway project of its own, with nothing in it but services that deploy ${repo}: one, or the three that an earlier run left.`)

const programs = Object.keys(PROGRAMS) as Program[] // the operator first, as it is the one there is to begin with
for (const name of programs.slice(services.length)) {
  try {
    await api('mutation($input: ServiceCreateInput!) { serviceCreate(input: $input) { id } }', {
      input: { projectId, environmentId, name, source: { repo }, branch: 'main', variables: { ...settings[name], MARKET_PROGRAM: name } },
    })
    console.log(`Added a service for the ${name}`)
    await sleep(1500) // so that they were not made in the same second
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : e}\nThis token may not add a service. Add ${3 - services.length} by hand (Create > GitHub Repo > ${repo}), and start this again.`)
  }
}

const place = Object.fromEntries((await listServices()).map((s, i) => [programs[i], s.id])) as Record<Program, string>
for (const name of programs) {
  // All of its variables are replaced, so that no key of an earlier market stays behind.
  await api('mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }', {
    input: { projectId, environmentId, serviceId: place[name], replace: true, skipDeploys: true, variables: { ...settings[name], MARKET_PROGRAM: name, RAILWAY_DEPLOYMENT_DRAINING_SECONDS: '60' } },
  })
}

// Only the operator is there for others to call.
const at = { projectId, environmentId, serviceId: place.operator }
await api('mutation($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input) }', {
  serviceId: place.operator,
  environmentId,
  input: { healthcheckPath: '/health', healthcheckTimeout: 120 },
}).catch((e) => console.log(`Railway will not wait for the operator to be healthy before it sends traffic (${e instanceof Error ? e.message : e})`))
const { domains } = await api<{ domains: { serviceDomains: { domain: string }[] } }>(
  'query($projectId: String!, $environmentId: String!, $serviceId: String!) { domains(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) { serviceDomains { domain } } }',
  at,
)
const domain =
  domains.serviceDomains[0]?.domain ??
  (await api<{ serviceDomainCreate: { domain: string } }>('mutation($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }', { input: { environmentId, serviceId: place.operator } }))
    .serviceDomainCreate.domain

const deploys = await Promise.all(
  programs.map(async (name) => {
    const { serviceInstanceDeployV2: id } = await api<{ serviceInstanceDeployV2: string }>(
      'mutation($serviceId: String!, $environmentId: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }',
      { serviceId: place[name], environmentId },
    )
    return { name, id }
  }),
)
console.log(`Started all three, with the operator at https://${domain}`)

for (const { name, id } of deploys) {
  const status = await until(
    `the ${name}`,
    async () => {
      const { deployment } = await api<{ deployment: { status: string } }>('query($id: String!) { deployment(id: $id) { status } }', { id })
      return ['SUCCESS', 'FAILED', 'CRASHED', 'REMOVED', 'SKIPPED'].includes(deployment.status) && deployment.status
    },
    900,
    5,
  )
  if (status !== 'SUCCESS') throw new Error(`the ${name} did not start: Railway says ${status}. Its logs there say why`)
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
console.log(`
The market is up. For the site (apps/site/src/config.ts, and connect-src in vercel.json):

  market contract  ${settings.operator.MARKET_CONTRACT}
  operator         https://${domain}

The admin still has to accept the market: call accept_admin on it with that account (the setup step says how).`)
