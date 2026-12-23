/**
 * Starts one of the three programs of a public market: the operator, the judge
 * or the demo hosts, as the variable MARKET_PROGRAM says (the operator without
 * one). For places like Railway, where three services deploy this repository
 * and each starts with `npm start`. They run apart so that the only one that
 * faces the internet, the operator, never has the keys of the other two.
 */
import { envOr } from '@market/core'
import { PROGRAMS } from './lib/processes.ts'

const program = envOr('MARKET_PROGRAM', 'operator')
if (!Object.hasOwn(PROGRAMS, program)) throw new Error(`MARKET_PROGRAM is ${program}, and there is only ${Object.keys(PROGRAMS).join(', ')}`)
await import(`../${PROGRAMS[program as keyof typeof PROGRAMS]}`)
