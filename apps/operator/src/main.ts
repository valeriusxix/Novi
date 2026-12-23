/** The operator, for this machine only (it listens on 127.0.0.1). Its settings are listed in run.ts. */
import { fileURLToPath } from 'node:url'
import { startOperator } from './run.ts'

await startOperator({ address: '127.0.0.1', cors: true, defaults: { stateDir: fileURLToPath(new URL('../../../.market/operator', import.meta.url)) } })
