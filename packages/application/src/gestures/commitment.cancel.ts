import * as commitments from '@abacus/commitments'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'
import { commitmentAnswer, shownCommitment } from './commitment.shared.ts'

/** Ends a commitment on a day: nothing is expected of it any more. Its past stays. */
export const cancelCommitment = defineEntry({
  name: 'commitment.cancel',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    id,
    /** Today unless it says otherwise. */
    effectiveOn: day.optional(),
  }),
  output: commitmentAnswer,
  async run({ sql, context: { userId, today } }, { id, effectiveOn = today }) {
    const cancelled = await commitments.cancelCommitment(sql, userId, id, effectiveOn, today)
    return { commitment: shownCommitment(cancelled) }
  },
})
