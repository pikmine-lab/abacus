import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry, refusedWith } from '../entry.ts'
import { amount, day, id } from '../fields.ts'
import { stated } from '../stated.ts'
import { MAX_INSTALLMENTS } from '../vocabulary.ts'
import { periodCount, periodUnit } from './commitment.shared.ts'

const tooLong = refusedWith('schedule_too_long', `A plan holds ${MAX_INSTALLMENTS} payments at most`)

/**
 * Records when a debtor said they would pay a share back, in place of what they
 * said before: that many equal payments, the last one carrying the rounding, or
 * each payment as promised. Either way they add up to the share exactly.
 */
export const planShare = defineEntry({
  name: 'share.plan',
  kind: 'gesture',
  access: 'owner',
  input: z
    .object({
      id,
      /** How many equal payments, from `firstDueOn`. */
      count: z
        .number()
        .refine(
          (said) => Number.isInteger(said) && said >= 1,
          refusedWith('bad_count', 'Not a whole number of payments, from 1'),
        )
        .refine((said) => said <= MAX_INSTALLMENTS, tooLong)
        .meta({ minimum: 1, maximum: MAX_INSTALLMENTS })
        .optional(),
      firstDueOn: day.optional(),
      /** A month apart unless it says otherwise. */
      periodUnit: periodUnit.optional(),
      periodCount: periodCount.optional(),
      /** Each payment as promised, instead of equal ones. */
      lines: z
        .array(z.object({ dueOn: day, amount }))
        .refine((lines) => lines.length <= MAX_INSTALLMENTS, tooLong)
        .meta({ maxItems: MAX_INSTALLMENTS })
        .optional(),
    })
    .refine(
      ({ lines, count, firstDueOn, periodUnit, periodCount }) =>
        lines
          ? [count, firstDueOn, periodUnit, periodCount].every((said) => said === undefined)
          : count !== undefined && firstDueOn !== undefined,
      'A plan says a count and a first day, or its lines',
    ),
  output: z.object({ plan: z.array(z.object({ dueOn: dayOutput, amount: amountOutput })) }),
  async run({ sql, context: { userId } }, { id, lines, count, firstDueOn, periodUnit, periodCount }) {
    const said = lines
      ? { lines }
      : { count: count!, firstDueOn: firstDueOn!, ...stated({ periodUnit, periodCount }) }
    const plan = await recoveries.setShareSchedule(sql, userId, id, said)
    // What is owed on an expense, or on the total of a financing, is in euros.
    return { plan: plan.map(({ dueOn, amount }) => ({ dueOn, amount: { amount, currency: 'EUR' } })) }
  },
})
