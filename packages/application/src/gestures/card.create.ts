import * as ledger from '@abacus/ledger'
import { compact } from '@abacus/platform'
import * as z from 'zod'
import { cardOutput, dayOfMonth, dayShift } from '../card-output.ts'
import { defineEntry } from '../entry.ts'
import { id, month, name } from '../fields.ts'
import { DEBIT_MODES } from '../vocabulary.ts'

/** What a card says about itself. A deferred one says its whole schedule, an immediate one has none. */
export const cardInput = z.object({
  name,
  accountId: id,
  expiryMonth: month,
  debitMode: z.enum(DEBIT_MODES),
  statementDay: dayOfMonth.optional(),
  statementShift: dayShift.optional(),
  debitDay: dayOfMonth.optional(),
  debitShift: dayShift.optional(),
})

export const createCard = defineEntry({
  name: 'card.create',
  kind: 'gesture',
  access: 'owner',
  input: cardInput,
  output: cardOutput,
  run: ({ sql, context }, input) =>
    ledger.createCard(sql, context.userId, compact(input) as ledger.CardInput),
})
