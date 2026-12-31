import { catchUpLinks, mirrorRecovery } from '@abacus/core/services/movementLinks'
import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'

/**
 * Drops a share by name: nobody owes it any more, or it was stated on the wrong
 * person. What came back on it did come in: its refunds are kept, and become plain
 * incomes, which the answer names.
 */
export const removeShare = defineEntry({
  name: 'share.remove',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: z.object({ becameIncomes: z.array(z.string()) }),
  async run({ sql, context: { userId } }, { id }) {
    // A refund the module does not know of would still name the share when the transaction ends.
    await throughLegacy(() => catchUpLinks(sql, userId, { shareIds: [id] }))
    const becameIncomes = await recoveries.removeShare(sql, userId, id)
    for (const income of becameIncomes)
      await mirrorRecovery(sql, income, { refundsShareId: null, reservesCommitmentId: null })
    return { becameIncomes }
  },
})
