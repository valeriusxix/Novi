/**
 * Puts the public testnet demo online: gives the market that `testnet:setup`
 * just made, with its relay and demo host keys, to the Railway service that
 * runs apps/relay/src/serve.ts, and starts it. Run by the Go live workflow.
 *
 *   RAILWAY_TOKEN   a project token of the Railway project that deploys this repository
 *
 * Testnet keys only. They go to Railway's variables and nowhere else, and none is printed.
 */
import railway from '../railway.json' with { type: 'json' }
import { CHANNEL_WASM, requireEnv } from '../packages/core/src/index.ts'
import { until } from './lib/processes.ts'
import { load, serverSettings } from './lib/state.ts'

const token = requireEnv('RAILWAY_TOKEN')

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

const settings = serverSettings(load())

const { projectToken } = await api<{ projectToken: { project: { id: string; name: string }; environment: { id: string; name: string } } }>(
  'query { projectToken { project { id name } environment { id name } } }',
)
const [projectId, environmentId] = [projectToken.project.id, projectToken.environment.id]
const { project } = await api<{ project: { services: { edges: { node: { id: string; name: string } }[] } } }>(
  'query($id: String!) { project(id: $id) { services { edges { node { id name } } } } }',
  { id: projectId },
)
const services = project.services.edges.map((e) => e.node)
console.log(`Project ${projectToken.project.name}, ${projectToken.environment.name}. Services: ${services.map((s) => s.name).join(', ') || 'none'}`)
// The token opens one project. More than one service in it could mean that this is somebody else's, so touch nothing.
if (services.length !== 1) throw new Error('This needs a Railway project of its own, with one service in it: this repository.')
const serviceId = services[0].id
const at = { projectId, environmentId, serviceId }

// The service may have a start command of its own, which wins over railway.json. Set it to the same.
const { build, deploy } = railway
await api('mutation($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input) }', {
  serviceId,
  environmentId,
  input: { startCommand: deploy.startCommand, buildCommand: build.buildCommand, healthcheckPath: deploy.healthcheckPath, healthcheckTimeout: deploy.healthcheckTimeout },
})
// A volume keeps the relay's vouchers, receipts and unpaid payouts across restarts. Railway allows one per service.
await api('mutation($input: VolumeCreateInput!) { volumeCreate(input: $input) { id } }', { input: { ...at, mountPath: '/data' } }).then(
  () => console.log('Added a disk for what the relay has to remember'),
  () => console.log('No disk added: the service most likely has one already'),
)
await api('mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }', {
  input: {
    ...at,
    skipDeploys: true,
    variables: {
      ...settings,
      RAILWAY_DEPLOYMENT_DRAINING_SECONDS: String(deploy.drainingSeconds),
    },
  },
})
const { domains } = await api<{ domains: { serviceDomains: { domain: string }[] } }>(
  'query($projectId: String!, $environmentId: String!, $serviceId: String!) { domains(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId) { serviceDomains { domain } } }',
  at,
)
const domain =
  domains.serviceDomains[0]?.domain ??
  (await api<{ serviceDomainCreate: { domain: string } }>('mutation($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }', { input: { environmentId, serviceId } })).serviceDomainCreate.domain
await api('mutation($serviceId: String!, $environmentId: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }', { serviceId, environmentId })
console.log(`Started a deploy to https://${domain}`)

const relay = await until(
  'the relay',
  async () => {
    const res = await fetch(`https://${domain}/info`, { signal: AbortSignal.timeout(10_000) })
    const info = (await res.json()) as { relay?: string; market?: string; channelWasm?: string; hostsOnline?: number }
    return info.market === settings.MARKET_CONTRACT && !!info.hostsOnline && info
  },
  600,
)
if (relay.channelWasm !== CHANNEL_WASM) throw new Error('The relay that answers takes another payment channel than this code')
console.log(`
The relay is up. For the site (apps/site/src/config.ts, and connect-src in vercel.json):

  market contract  ${settings.MARKET_CONTRACT}
  relay            https://${domain}`)
