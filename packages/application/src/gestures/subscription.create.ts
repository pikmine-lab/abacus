import * as commitments from '@abacus/commitments'
import { setCommitmentSharesIn } from '@abacus/core/services/advances'
import { linkCommitment } from '@abacus/core/services/commitmentLinks'
import * as z from 'zod'
import { defineGestureAtRates } from '../entry.ts'
import { amount, checkNote, day, id } from '../fields.ts'
import { stated } from '../stated.ts'
import { DIRECTIONS, JUDGMENTS } from '../vocabulary.ts'
import {
  commitmentWithActors,
  currency,
  label,
  periodCount,
  periodUnit,
  shownCommitment,
} from './commitment.shared.ts'
import { actorRef, actorsNamed, shares } from './movement.shared.ts'

/**
 * Declares a payment that comes back until it is cancelled, or an income that
 * does, with its activity and who pays part of each occurrence back. Refused for
 * any reason, nothing of it stays, the actors included.
 */
export const createSubscription = defineGestureAtRates({
  name: 'subscription.create',
  access: 'owner',
  input: z.object({
    label,
    /** Who is paid, or who pays when it is an income. */
    actor: actorRef,
    accountId: id,
    /** An expense unless it says otherwise. */
    direction: z.enum(DIRECTIONS).optional(),
    /** An expense only: the card it is billed to, which debits the account. */
    cardId: id.optional(),
    /** What one occurrence costs. */
    amount,
    /** Euros unless it says otherwise: each occurrence converts at the rate of its day. */
    currency: currency.optional(),
    periodUnit,
    periodCount: periodCount.optional(),
    firstDueOn: day,
    categoryId: id.optional(),
    activityId: id.optional(),
    judgment: z.enum(JUDGMENTS).optional(),
    judgmentNote: checkNote.optional(),
    /** The day until which it cannot be cancelled. */
    engagedUntil: day.optional(),
    /** An expense only: what others pay back of each occurrence, in its currency. */
    refundShares: shares.optional(),
  }),
  output: commitmentWithActors,
  needs: async ({ context: { today } }, { currency }) => commitments.currencyNeeds(currency, today),
  async run({ sql, context: { userId, today }, rates }, { actor, activityId, refundShares, ...terms }) {
    const actors = actorsNamed(sql, userId)
    const said = stated({ ...terms, actorId: await actors.idOf(actor) })
    const subscription = await commitments.createSubscription(sql, userId, said, today, rates)
    await linkCommitment(sql, userId, subscription.id, { activityId })
    if (refundShares) {
      const owed = await actors.sharesOf(refundShares)
      const ofEach = owed.map((share) => ({ ...share, perOccurrence: true }))
      await setCommitmentSharesIn(sql, userId, subscription, ofEach)
    }
    return { commitment: shownCommitment(subscription), createdActors: actors.created }
  },
})
