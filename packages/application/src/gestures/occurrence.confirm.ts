import * as commitments from '@abacus/commitments'
import { commitmentLinksOf, planLinks } from '@abacus/core/services/commitmentLinks'
import { linkOthers } from '@abacus/core/services/movementLinks'
import { alignPlans, plansOf, recordPlanOperation } from '@abacus/investments'
import * as ledger from '@abacus/ledger'
import type { Executor } from '@abacus/platform'
import { createShares } from '@abacus/recoveries'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineGestureAtRates, refusedWith } from '../entry.ts'
import { amount, day, id } from '../fields.ts'
import { stated } from '../stated.ts'
import { movementOutput, NO_RECOVERY, shown } from './movement.shared.ts'
import { settleCash } from './operation.shared.ts'

/** Twelve digits before the point, what the column holds, and as many decimals as an amount may have. */
const QUANTITY = /^\d{1,12}(\.\d{1,324})?$/

/** How many units an order bought: more than nothing, once rounded to the eight decimals kept. */
const quantity = z
  .string()
  .refine(
    (value) => QUANTITY.test(value) && Number(value) >= 0.000000005 && Number(value) < 1e12,
    refusedWith('needs_quantity', 'Not a quantity above zero'),
  )
  .meta({ maxLength: 12 + 1 + 324 })

/** What a purchase cost, which nothing rounds before the column does: it has to hold there. */
const invested = amount.refine(
  (value) => Number(value) >= 0.005 && Number(value) < 9_999_999_999.995,
  refusedWith('bad_amount', 'An amount is at least a cent, once rounded, and has ten digits at most'),
)

/**
 * What a placement buys, once brought to what an image that knows only the column
 * of the commitment wrote there. The gesture holds the commitment.
 */
async function assetBought(sql: Executor, userId: string, commitmentId: string): Promise<string | undefined> {
  const commitmentIds = [commitmentId]
  await alignPlans(sql, await planLinks(sql, { userId, commitmentIds }))
  return (await plansOf(sql, userId, commitmentIds)).get(commitmentId)
}

/**
 * Turns the next occurrence of a commitment into the movement that paid it,
 * with the activity and the shares the commitment states, and moves on to the
 * following one. An occurrence of an investment plan is a transfer and the
 * purchase it funded: both are written, or neither.
 *
 * `dueOn` and `installmentId` say which occurrence the person has in front of
 * them: settled meanwhile, it is refused rather than the following one paid in
 * its place. Without them, the next one is settled, whichever it is.
 *
 * The shares are written before the line of a financing is settled: a settled
 * line already gives its part to the claims on the total.
 */
export const confirmOccurrence = defineGestureAtRates({
  name: 'occurrence.confirm',
  access: 'owner',
  input: z.object({
    id,
    dueOn: day.optional(),
    /** Financing only: tells two lines due the same day apart. */
    installmentId: id.optional(),
    /** What was really paid, in the currency of the commitment, when it is not what was expected. */
    amount: amount.optional(),
    /** The day it was really paid, when it is not the day it was due. */
    happenedOn: day.optional(),
    /** The amount confirmed is the one to expect from now on. A financing has none: its schedule is revised. */
    usualFromNowOn: z.boolean().optional(),
    /** With a foreign currency only: the euros the bank moved, instead of the rate of the day. */
    eurAmount: amount.optional(),
    /** Investment plan only, and required there: no price known here gives it. */
    quantity: quantity.optional(),
    /** Investment plan only: what the purchase cost, when it is not the whole amount moved. */
    investedAmount: invested.optional(),
  }),
  output: z.object({
    movement: movementOutput,
    /** Investment plan only: the purchase the movement funded. */
    operation: z.object({ quantity: z.string(), amount: amountOutput }).nullable(),
    settled: z.object({
      dueOn: dayOutput,
      expected: amountOutput,
      differs: z.boolean(),
      usualChanged: z.boolean(),
      /** Investment plan only: what the purchase did not use. */
      leftInCash: amountOutput.nullable(),
    }),
    /** Null once a financing has nothing left to pay. */
    nextDueOn: dayOutput.nullable(),
  }),
  needs: ({ sql, context: { userId, today } }, { id, happenedOn, eurAmount }) =>
    commitments.occurrenceRateNeeds(sql, userId, id, { happenedOn, eurAmount }, today),
  async run({ sql, context: { userId, today }, rates }, { id, ...said }) {
    const occurrence = await commitments.occurrenceToConfirm(sql, userId, id, said, today)
    const { commitment } = occurrence
    const carried = (await commitmentLinksOf(sql, userId, [commitment.id])).get(commitment.id)
    const placement = commitment.kind === 'investment_plan'
    const assetId = placement ? await assetBought(sql, userId, commitment.id) : undefined
    const movement = await ledger.declareMovement(sql, userId, occurrence.movement, rates)
    const links = await linkOthers(sql, userId, movement, {
      // None is said as such: left out, it would be inherited from the account or the actor.
      activityId: carried?.activityId ?? null,
      commitmentId: id,
    })
    await createShares(sql, userId, id, movement)
    const bought = placement
      ? await recordPlanOperation(
          sql,
          userId,
          stated({
            accountId: commitment.targetAccountId!,
            assetId,
            type: 'buy' as const,
            quantity: said.quantity,
            amount: said.investedAmount ?? movement.amount,
            operatedOn: movement.happenedOn,
            movementId: movement.id,
          }),
        )
      : null
    if (bought) await settleCash(sql, userId, [bought.cash])
    const { nextDueOn, ...settled } = await commitments.recordOccurrence(
      sql,
      userId,
      occurrence,
      movement,
      said,
      today,
    )
    const billed = (amount: string) => ({ amount, currency: commitment.currency })
    return {
      movement: shown(movement, { ...links, ...NO_RECOVERY }),
      operation: bought && {
        quantity: bought.operation.quantity!,
        amount: { amount: bought.operation.amount, currency: bought.operation.currency },
      },
      settled: {
        ...settled,
        expected: billed(settled.expected),
        leftInCash: settled.leftInCash === null ? null : billed(settled.leftInCash),
      },
      nextDueOn,
    }
  },
})
