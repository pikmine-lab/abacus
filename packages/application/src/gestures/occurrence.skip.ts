import * as commitments from '@abacus/commitments'
import * as z from 'zod'
import { dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'

/**
 * Passes over the next occurrence of a subscription or of an investment plan,
 * which will not happen: a free month, a paused service. Nothing is paid. A
 * line of a financing is owed: it is confirmed, or its schedule revised.
 *
 * `dueOn` and `installmentId` say which occurrence the person has in front of
 * them, as for a confirmation.
 */
export const skipOccurrence = defineEntry({
  name: 'occurrence.skip',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, dueOn: day.optional(), installmentId: id.optional() }),
  output: z.object({ skippedOn: dayOutput, nextDueOn: dayOutput }),
  run: ({ sql, context: { userId, today } }, { id, ...seen }) =>
    commitments.skipNextOccurrence(sql, userId, id, seen, today),
})
