import { closeDb } from '@abacus/core/db'
import type { Driver, Steps } from '@abacus/use-case-language'
import { accountsSteps } from './accounts.ts'
import { advancesSteps } from './advances.ts'
import { balanceHistorySteps } from './balance-history.ts'
import { businessSteps } from './business.ts'
import { catalogSteps } from './catalog.ts'
import { commitmentsSteps } from './commitments.ts'
import { preparationContext } from './context.ts'
import { identitySteps } from './identity.ts'
import { investmentsSteps } from './investments.ts'
import { ledgerSteps } from './ledger.ts'
import { reportingSteps } from './reporting.ts'
import { venuesSteps } from './venues.ts'

/**
 * The preparation driver: builds the starting state of a case through the
 * back, as the demo seed does, never through an interface under test nor
 * straight into the tables. A step calls the entry of the application layer,
 * or the service of packages/core for what has no entry yet. It also plays
 * every step, so a case can be checked against the back alone.
 */
export function preparationDriver(env: { mcpUrl: string; webUrl: string }): Driver {
  return {
    name: 'preparation',
    async open(user) {
      const ctx = preparationContext(user, env.mcpUrl, env.webUrl)
      const steps: Partial<Steps> = {
        ...ledgerSteps(ctx),
        ...accountsSteps(ctx),
        ...balanceHistorySteps(ctx),
        ...commitmentsSteps(ctx),
        ...advancesSteps(ctx),
        ...businessSteps(ctx),
        ...investmentsSteps(ctx),
        ...venuesSteps(ctx),
        ...catalogSteps(ctx),
        ...reportingSteps(ctx),
        ...identitySteps(ctx),
      }
      return { steps, close: async () => {} }
    },
    shutdown: closeDb,
  }
}
