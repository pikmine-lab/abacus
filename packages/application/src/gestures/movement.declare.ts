import { holdPaidBy } from '@abacus/commitments'
import * as ledger from '@abacus/ledger'
import { Refusal } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { defineGestureAtRates } from '../entry.ts'
import { id, month } from '../fields.ts'
import { stated } from '../stated.ts'
import {
  actorRef,
  actorsNamed,
  createdActor,
  movementFields,
  movementOutput,
  shares,
  shown,
  takeRefunds,
  tie,
  vat,
} from './movement.shared.ts'

const { happenedOn, amount, currency, eurAmount, note, refundedBy } = movementFields

/**
 * Declares a movement of money, from one source to one target, with what it is
 * tied to, who owes what of it, and the incomes that paid it back: declared
 * before, or written now when every share came back the same day. Refused for any
 * reason, nothing of it stays, the actors included.
 */
export const declareMovement = defineGestureAtRates({
  name: 'movement.declare',
  access: 'owner',
  input: z.object({
    happenedOn,
    amount,
    /** Euros unless it says otherwise. */
    currency: currency.optional(),
    eurAmount: eurAmount.optional(),
    sourceAccountId: id.optional(),
    sourceActor: actorRef.optional(),
    targetAccountId: id.optional(),
    targetActor: actorRef.optional(),
    categoryId: id.optional(),
    /** Absent: inherited from the invoice, the actor or the account. Null: none. */
    activityId: id.nullable().optional(),
    note: note.optional(),
    /** The month it is about, when that is not the one it settles in. */
    accrualMonth: month.nullable().optional(),
    ghost: z.boolean().optional(),
    cardId: id.optional(),
    vatAmount: vat.optional(),
    invoiceId: id.optional(),
    reservesCommitmentId: id.optional(),
    /** The share this income pays back, or the expense whose share it is. */
    refundsShareId: id.optional(),
    refundsMovementId: id.optional(),
    refundShares: shares.optional(),
    refundedBy: refundedBy.optional(),
    /** Every share came back the same day: their refunds are written too. */
    refundedNow: z.boolean().optional(),
  }),
  output: z.object({ movement: movementOutput, createdActors: z.array(createdActor) }),
  needs: async (_, { happenedOn, currency, eurAmount, sourceAccountId, targetAccountId }) =>
    ledger.rateNeedsOf(stated({ happenedOn, currency, eurAmount, sourceAccountId, targetAccountId })),
  async run({ sql, context: { userId, today }, rates }, input) {
    const { refundsMovementId, refundShares, refundedBy = [] } = input
    // The commitments first: whoever deletes a movement that paid one holds it, then the movement.
    const paidWith = [refundsMovementId, ...refundedBy]
    await holdPaidBy(sql, userId, paidWith, today, [input.reservesCommitmentId])
    await ledger.holdMovements(sql, userId, paidWith)
    const actors = actorsNamed(sql, userId)
    const movement = await ledger.declareMovement(
      sql,
      userId,
      stated({
        happenedOn: input.happenedOn,
        amount: input.amount,
        currency: input.currency,
        eurAmount: input.eurAmount,
        sourceAccountId: input.sourceAccountId,
        sourceActorId: input.sourceActor && (await actors.idOf(input.sourceActor)),
        targetAccountId: input.targetAccountId,
        targetActorId: input.targetActor && (await actors.idOf(input.targetActor)),
        categoryId: input.categoryId,
        note: input.note,
        accrualMonth: input.accrualMonth ?? undefined,
        ghost: input.ghost,
        cardId: input.cardId,
      }),
      rates,
    )
    const owed = refundShares && (await actors.sharesOf(refundShares))
    const links = await tie(sql, userId, movement, {
      activityId: input.activityId,
      vatAmount: input.vatAmount === undefined ? undefined : Number(input.vatAmount),
      invoiceId: input.invoiceId,
      reservesCommitmentId: input.reservesCommitmentId,
      refundsShareId: input.refundsShareId,
      refundsMovementId,
    })
    if (owed) await recoveries.setMovementShares(sql, userId, movement, owed)
    await takeRefunds(sql, userId, movement.id, refundedBy, rates)
    if (input.refundedNow) {
      if (!owed?.length)
        throw new Refusal(
          'not_an_advance',
          'Only an advance can be refunded on the spot: state who owes what',
        )
      for (const { id } of await recoveries.sharesOn(sql, userId, { movementIds: [movement.id] })) {
        // No day is said: each refund takes that of the purchase.
        const said = await recoveries.refundDefaults(sql, userId, id, {}, today)
        await tie(sql, userId, await ledger.declareMovement(sql, userId, said), { refundsShareId: id })
      }
    }
    return { movement: shown(movement, links), createdActors: actors.created }
  },
})
