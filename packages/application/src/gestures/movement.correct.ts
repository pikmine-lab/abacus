import { holdPaidBy, realignInstallment } from '@abacus/commitments'
import { commitmentFedBy } from '@abacus/core/services/movementLinks'
import * as ledger from '@abacus/ledger'
import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { defineGestureAtRates } from '../entry.ts'
import { id, month } from '../fields.ts'
import { stated } from '../stated.ts'
import {
  actorRef,
  actorsNamed,
  createdActor,
  movementBefore,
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
 * Corrects a declared movement: what is absent keeps its value, null clears it.
 * What it becomes satisfies the rules of a declaration, its links included, and
 * the occurrence or the balance check it comes from is never touched. Refused
 * for any reason, it stays as it was and no actor is created.
 */
export const correctMovement = defineGestureAtRates({
  name: 'movement.correct',
  access: 'owner',
  input: z.object({
    id,
    happenedOn: happenedOn.optional(),
    /** Alone: the euros that moved. With `currency`: what was paid in it. */
    amount: amount.optional(),
    /** Declares anew what was paid. EUR drops an original declared by mistake. */
    currency: currency.optional(),
    eurAmount: eurAmount.optional(),
    sourceAccountId: id.nullable().optional(),
    sourceActor: actorRef.nullable().optional(),
    targetAccountId: id.nullable().optional(),
    targetActor: actorRef.nullable().optional(),
    categoryId: id.nullable().optional(),
    activityId: id.nullable().optional(),
    note: note.nullable().optional(),
    accrualMonth: month.nullable().optional(),
    ghost: z.boolean().optional(),
    cardId: id.nullable().optional(),
    vatAmount: vat.nullable().optional(),
    invoiceId: id.nullable().optional(),
    reservesCommitmentId: id.nullable().optional(),
    refundsShareId: id.nullable().optional(),
    refundsMovementId: id.nullable().optional(),
    /** Restated whole: who is left out owes nothing any more, null drops them all. */
    refundShares: shares.nullable().optional(),
    refundedBy: refundedBy.optional(),
  }),
  output: z.object({ movement: movementOutput, createdActors: z.array(createdActor) }),
  needs: ({ sql, context: { userId } }, input) => {
    const { happenedOn, currency, eurAmount, sourceAccountId, targetAccountId } = input
    const edit = stated({ happenedOn, currency, eurAmount, sourceAccountId, targetAccountId })
    return ledger.correctionRateNeeds(sql, userId, input.id, edit)
  },
  async run({ sql, context: { userId, today }, rates }, input) {
    // The commitments first, the one an income is or stays received for included: a revised
    // schedule holds one, then the movements that paid it.
    const { reservesCommitmentId: said } = input
    const fed = said === undefined ? await commitmentFedBy(sql, userId, input.id) : said
    const paidWith = [input.id, input.refundsMovementId, ...(input.refundedBy ?? [])]
    await holdPaidBy(sql, userId, paidWith, today, [fed])
    // Then all the movements at once, before anything of them is read: what an income is
    // tied to, and what an expense is owed, stay as they are until the end.
    await ledger.holdMovements(sql, userId, paidWith)
    const before = await movementBefore(sql, userId, input.id)
    const actors = actorsNamed(sql, userId)
    const after = await ledger.correctMovement(
      sql,
      userId,
      input.id,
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
        accrualMonth: input.accrualMonth,
        ghost: input.ghost,
        cardId: input.cardId,
      }),
      rates,
    )
    const owed = input.refundShares && (await actors.sharesOf(input.refundShares))
    const links = await tie(
      sql,
      userId,
      after,
      {
        activityId: input.activityId,
        vatAmount: typeof input.vatAmount === 'string' ? Number(input.vatAmount) : input.vatAmount,
        invoiceId: input.invoiceId,
        reservesCommitmentId: input.reservesCommitmentId,
        refundsShareId: input.refundsShareId,
        refundsMovementId: input.refundsMovementId,
      },
      before,
    )
    await recoveries.setMovementShares(sql, userId, after, owed === null ? [] : owed, before)
    await takeRefunds(sql, userId, after.id, input.refundedBy, rates)
    await realignInstallment(sql, userId, after)
    return { movement: shown(after, links), createdActors: actors.created }
  },
})
