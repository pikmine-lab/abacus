import * as commitments from '@abacus/commitments'
import * as ledger from '@abacus/ledger'
import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { defineGestureAtRates, refusedWith } from '../entry.ts'
import { amount, day, id } from '../fields.ts'
import { MAX_INSTALLMENTS } from '../vocabulary.ts'
import { commitmentAnswer, shownCommitment } from './commitment.shared.ts'
import { movementBefore, releaseMovement, tie } from './movement.shared.ts'

/**
 * As wide as what may be recorded: a schedule from before they had a bound comes
 * back whole when one of its lines is revised, and the module refuses only the
 * one that grows.
 */
const LONGEST_REVISED = 10_000

/**
 * Revises the schedule of a financing: a day pushed back, an amount
 * renegotiated, a line added or dropped. What is given is the whole schedule, in
 * the order of the contract: a line is kept by its id, added without one, and
 * dropped when it is left out. The total, the number of lines and what falls
 * next follow.
 *
 * A paid line and the movement that paid it say the same thing: a new amount or
 * a new day corrects the movement, and dropping the line deletes it. A day moved
 * alone keeps the euros the bank took; a new amount in a foreign currency
 * converts at the rate of the day of its line.
 *
 * Refused for any reason, the schedule and the movements stay as they were:
 * `refunded_movement` when a line to drop was paid back, and what others owe
 * has to hold in the new schedule.
 */
export const reviseSchedule = defineGestureAtRates({
  name: 'financing.revise-schedule',
  access: 'owner',
  input: z.object({
    id,
    installments: z
      .array(z.object({ id: id.optional(), dueOn: day, amount }))
      .refine(
        (lines) => lines.length <= LONGEST_REVISED,
        refusedWith('schedule_too_long', `A schedule holds ${MAX_INSTALLMENTS} installments at most`),
      )
      .meta({ maxItems: LONGEST_REVISED }),
  }),
  output: commitmentAnswer,
  needs: ({ sql, context: { userId, today } }, { id, installments }) =>
    commitments.revisionRateNeeds(sql, userId, id, installments, today),
  async run({ sql, context: { userId, today }, rates }, { id, installments }) {
    const revision = await commitments.planRevision(sql, userId, id, installments, today)
    // All the movements it changes at once, by ascending id: those it deletes, and those it corrects.
    const changed = [...revision.removed, ...revision.corrected.map(({ movementId }) => movementId)]
    await ledger.holdMovements(sql, userId, changed, { toDelete: true })
    for (const movementId of revision.removed) {
      await releaseMovement(sql, userId, movementId)
      await ledger.deleteMovement(sql, userId, movementId)
    }
    await commitments.applyRevision(sql, userId, revision, today)
    for (const { movementId, edit } of revision.corrected) {
      const before = await movementBefore(sql, userId, movementId)
      const after = await ledger.correctMovement(sql, userId, movementId, edit, rates)
      await tie(sql, userId, after, {}, before)
      // Not told what the line was: a revision changes what each one is a part of, and
      // so what others can owe of it, even when the line itself costs the same.
      await recoveries.setMovementShares(sql, userId, after, undefined)
      await commitments.realignInstallment(sql, userId, after)
    }
    // Read again: a corrected movement has the last word on the line it paid.
    const financing = await commitments.commitmentOf(sql, userId, id, today)
    await recoveries.setCommitmentShares(sql, userId, financing, undefined, today)
    return { commitment: shownCommitment(financing) }
  },
})
