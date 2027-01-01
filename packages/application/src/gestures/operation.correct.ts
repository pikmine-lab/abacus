import * as investments from '@abacus/investments'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { day, id, note } from '../fields.ts'
import { stated } from '../stated.ts'
import { decimal, operationOutput, shownOperation } from './operation.record.ts'
import { settleCash } from './operation.shared.ts'

/**
 * Corrects a mistyped operation, and the money it moved with it. What is absent stays as
 * it is, and a null note clears it. Neither its type nor its asset changes: that would
 * be another operation, to record once this one is deleted.
 */
export const correctOperation = defineEntry({
  name: 'operation.correct',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    id,
    accountId: id.optional(),
    quantity: decimal.optional(),
    amount: decimal.optional(),
    /** Instead of the amount, which is then this times the quantity, corrected or not. */
    unitPrice: decimal.optional(),
    operatedOn: day.optional(),
    note: note.nullable().optional(),
  }),
  output: z.object({ operation: operationOutput }),
  async run({ sql, context: { userId } }, { id, ...edit }) {
    const { operation, cash } = await investments.correctOperation(sql, userId, id, stated(edit))
    if (cash) await settleCash(sql, userId, [cash])
    return { operation: shownOperation(operation) }
  },
})
