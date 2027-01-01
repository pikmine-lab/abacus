import { catchUpLinks, linkOthers, mirrorRecovery } from '@abacus/core/services/movementLinks'
import * as ledger from '@abacus/ledger'
import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { amount, day, id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { stated } from '../stated.ts'
import { movementOutput, shown } from './movement.shared.ts'

/**
 * A share came back, in full or in part: writes the income that says so, from
 * whoever owed it to the account that paid. In euros, as what is owed. Refused for
 * any reason, no income stays.
 */
export const refundShare = defineEntry({
  name: 'share.refund',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    id,
    /** What is still owed unless it says otherwise. */
    amount: amount.optional(),
    /** Today unless it says otherwise. */
    on: day.optional(),
  }),
  output: z.object({ movement: movementOutput }),
  async run({ sql, context: { userId, today } }, { id, amount, on = today }) {
    // What the module does not know came back would be paid back a second time.
    await throughLegacy(() => catchUpLinks(sql, userId, { shareIds: [id] }))
    const said = stated({ amount, on })
    const income = await ledger.declareMovement(
      sql,
      userId,
      await recoveries.refundDefaults(sql, userId, id, said, today),
    )
    const refund = { refund: { shareId: id } }
    const { links } = await recoveries.tieIncome(sql, userId, income, refund, { paysInvoice: false })
    const others = await throughLegacy(() => linkOthers(sql, userId, income, {}))
    await mirrorRecovery(sql, income.id, links)
    return { movement: shown(income, { ...others, ...links }) }
  },
})
