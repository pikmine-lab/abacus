import * as commitments from '@abacus/commitments'
import { linkCommitment, mirrorPlan } from '@abacus/core/services/commitmentLinks'
import { attachPlan } from '@abacus/investments'
import { holdAccounts } from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { amount, day, id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { stated } from '../stated.ts'
import { assetIdOf, assetRef } from './asset.shared.ts'
import { commitmentAnswer, label, periodCount, periodUnit, shownCommitment } from './commitment.shared.ts'

/**
 * Declares euros that leave an account for an investment one, period after
 * period, to buy an asset there. It pays nobody: it has no actor and no
 * category. Refused for any reason, nothing of it stays, the asset included.
 */
export const createInvestmentPlan = defineEntry({
  name: 'investment-plan.create',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    label,
    /** The account the money leaves. */
    accountId: id,
    /** The investment account it feeds, where the purchase lands. */
    targetAccountId: id,
    asset: assetRef,
    /** What is paid in each time, in euros. */
    amount,
    periodUnit,
    periodCount: periodCount.optional(),
    firstDueOn: day,
    activityId: id.optional(),
  }),
  output: commitmentAnswer,
  run: ({ sql, context: { userId, today } }, { asset, activityId, ...terms }) =>
    throughLegacy(async () => {
      const assetId = await assetIdOf(sql, userId, asset)
      // The one it feeds stays an investment account until the plan is kept.
      await holdAccounts(sql, userId, [terms.accountId, terms.targetAccountId])
      const plan = await commitments.createPlan(sql, userId, stated(terms), today)
      await linkCommitment(sql, userId, plan.id, { activityId })
      await attachPlan(sql, userId, plan.id, assetId)
      await mirrorPlan(sql, userId, plan.id, assetId)
      return { commitment: shownCommitment(plan) }
    }),
})
