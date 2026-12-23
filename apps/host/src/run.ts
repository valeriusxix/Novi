import type { Keypair } from '@stellar/stellar-sdk'
import type { MarketContract } from '@market/core'
import { loadModel } from '@market/runner'
import { HostClient } from '@market/sdk'
import { HostAgent, type AgentOptions } from './agent.ts'

/** Start a host with the account `key`, which has to have joined the market. */
export async function startHost({ key, market, model, log = console.log, ...rest }: Omit<AgentOptions, 'host'> & { key: Keypair; market: MarketContract }): Promise<HostAgent> {
  let ready: string | undefined
  if (model) {
    log(`loading ${model}…`)
    await loadModel(model).then(
      () => {
        ready = model
        log('the model is ready')
      },
      (e) => log(`the model is not available, so no text generation: ${e instanceof Error ? e.message : e}`),
    )
  }
  const agent = new HostAgent({ host: new HostClient({ market, key }), model: ready, log, ...rest })
  agent.start()
  return agent
}
