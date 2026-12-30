import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { checkFrom, checkOutput } from '../check-output.ts'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { stated } from '../stated.ts'

/**
 * The balance checks of an account, or of every one, most recent first, a
 * hundred at a time unless told otherwise. `next`, passed back as `after`,
 * reads the following page; it is null on the last one.
 */
export const balanceChecks = defineEntry({
  name: 'balance-checks',
  kind: 'query',
  access: 'owner',
  input: z.object({
    accountId: id.optional(),
    after: z.string().max(64).optional(),
    limit: z.int().min(1).max(200).optional(),
  }),
  output: z.object({ checks: z.array(checkOutput), next: z.string().nullable() }),
  async run({ sql, context: { userId } }, { limit = 100, ...from }) {
    if (from.accountId) await ledger.accountOf(sql, userId, from.accountId)
    const { checks, next } = await ledger.listChecks(sql, userId, { ...stated(from), limit })
    return { checks: checks.map(checkFrom), next }
  },
})
