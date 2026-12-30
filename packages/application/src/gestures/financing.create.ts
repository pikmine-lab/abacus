import * as commitments from '@abacus/commitments'
import { setCommitmentSharesIn } from '@abacus/core/services/advances'
import { linkCommitment } from '@abacus/core/services/commitmentLinks'
import * as z from 'zod'
import { defineGestureAtRates, refusedWith } from '../entry.ts'
import { amount, day, id } from '../fields.ts'
import { stated } from '../stated.ts'
import { MAX_INSTALLMENTS } from '../vocabulary.ts'
import {
  commitmentShares,
  commitmentWithActors,
  currency,
  label,
  periodCount,
  periodUnit,
  sharesOf,
  shownCommitment,
} from './commitment.shared.ts'
import { actorRef, actorsNamed } from './movement.shared.ts'

const tooLong = refusedWith('schedule_too_long', `A schedule holds ${MAX_INSTALLMENTS} installments at most`)

/**
 * Declares a payment that ends with its schedule, with its activity and who pays
 * part of it back: of each installment, or of the total. The schedule is the one
 * given, or equal installments worked out from the total. Refused for any
 * reason, nothing of it stays, the actors included.
 */
export const createFinancing = defineGestureAtRates({
  name: 'financing.create',
  access: 'owner',
  input: z.object({
    label,
    /** Who is owed. */
    actor: actorRef,
    accountId: id,
    /** The card its installments are charged to, which debits the account. */
    cardId: id.optional(),
    /** Euros unless it says otherwise, for as long as it lasts. */
    currency: currency.optional(),
    installmentsTotal: z
      .int()
      .min(1)
      .refine((lines) => lines <= MAX_INSTALLMENTS, tooLong)
      .meta({ maximum: MAX_INSTALLMENTS }),
    /** What is owed in all. Left out, the lines say it. */
    totalAmount: amount.optional(),
    /** The schedule as the contract states it, in its order, when it is not equal amounts one period apart. */
    installments: z
      .array(z.object({ dueOn: day, amount }))
      .refine((lines) => lines.length <= MAX_INSTALLMENTS, tooLong)
      .meta({ maxItems: MAX_INSTALLMENTS })
      .optional(),
    /** A month unless it says otherwise. */
    periodUnit: periodUnit.optional(),
    periodCount: periodCount.optional(),
    firstDueOn: day,
    categoryId: id.optional(),
    activityId: id.optional(),
    refundShares: commitmentShares.optional(),
  }),
  output: commitmentWithActors,
  needs: async ({ context: { today } }, { currency }) => commitments.currencyNeeds(currency, today),
  async run({ sql, context: { userId, today }, rates }, { actor, activityId, refundShares, ...terms }) {
    const actors = actorsNamed(sql, userId)
    const said = stated({ ...terms, actorId: await actors.idOf(actor) })
    const financing = await commitments.createFinancing(sql, userId, said, today, rates)
    await linkCommitment(sql, userId, financing.id, { activityId })
    if (refundShares)
      await setCommitmentSharesIn(sql, userId, financing, await sharesOf(actors, refundShares))
    return { commitment: shownCommitment(financing), createdActors: actors.created }
  },
})
