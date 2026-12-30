import * as module from '@abacus/commitments'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'

/**
 * The schedule of a financing, in the order of the contract. A line is due
 * until a movement settles it: its amount and its day are then what that
 * movement really paid, and when. Empty on what is no financing.
 */
export const financingSchedule = defineEntry({
  name: 'financing.schedule',
  kind: 'query',
  access: 'owner',
  input: z.object({ id }),
  output: z.object({
    installments: z.array(
      z.object({
        id: z.string(),
        position: z.int(),
        dueOn: dayOutput,
        /** In the currency of the financing. */
        amount: amountOutput,
        movementId: z.string().nullable(),
      }),
    ),
  }),
  async run({ sql, context: { userId, today } }, input) {
    const { currency } = await module.commitmentOf(sql, userId, input.id, today)
    const lines = await module.financingSchedule(sql, userId, input.id, today)
    return { installments: lines.map((line) => ({ ...line, amount: { amount: line.amount, currency } })) }
  },
})
