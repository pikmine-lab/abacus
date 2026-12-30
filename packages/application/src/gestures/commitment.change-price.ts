import * as commitments from '@abacus/commitments'
import { checkSharesAfterPrice } from '@abacus/core/services/advances'
import * as z from 'zod'
import { defineGestureAtRates } from '../entry.ts'
import { amount, day, id } from '../fields.ts'
import { stated } from '../stated.ts'
import { commitmentAnswer, currency, shownCommitment } from './commitment.shared.ts'

/**
 * Changes what an occurrence costs from the next one on, and keeps the day of
 * the change. What others pay back of each occurrence stays as it was stated: a
 * price below it, or another currency under it, is refused.
 */
export const changeCommitmentPrice = defineGestureAtRates({
  name: 'commitment.change-price',
  access: 'owner',
  input: z.object({
    id,
    amount,
    /** The one it bills in unless it says otherwise. */
    currency: currency.optional(),
    /** Today unless it says otherwise. */
    effectiveOn: day.optional(),
  }),
  output: commitmentAnswer,
  needs: ({ sql, context: { userId, today } }, { id, currency }) =>
    commitments.priceRateNeeds(sql, userId, id, currency, today),
  async run({ sql, context: { userId, today }, rates }, { id, effectiveOn = today, ...price }) {
    const said = stated({ ...price, effectiveOn })
    const { before, after } = await commitments.changeAmount(sql, userId, id, said, today, rates)
    await checkSharesAfterPrice(sql, before, after)
    return { commitment: shownCommitment(after) }
  },
})
