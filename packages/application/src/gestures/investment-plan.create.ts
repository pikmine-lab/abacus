import * as commitments from '@abacus/commitments'
import { linkCommitment, mirrorPlan } from '@abacus/core/services/commitmentLinks'
import { declareAssetIn } from '@abacus/core/services/investments'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { amount, day, id, name } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { stated } from '../stated.ts'
import { INSTRUMENT_KINDS, PRICE_SOURCES } from '../vocabulary.ts'
import { commitmentAnswer, label, periodCount, periodUnit, shownCommitment } from './commitment.shared.ts'

/**
 * What a plan buys: an asset already declared, by id, or an instrument found on
 * a market. One the person already holds is that asset; any other is declared in
 * the transaction of the gesture: refused, it leaves none behind.
 */
const boughtAsset = z.union([
  z.object({ id }),
  z.object({
    name,
    instrument: z.object({
      kind: z.enum(INSTRUMENT_KINDS),
      priceSource: z.enum(PRICE_SOURCES),
      /** What its source knows it by. */
      priceSourceRef: name,
      name,
      isin: name.nullable().optional(),
    }),
  }),
])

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
    asset: boughtAsset,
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
      const { id: assetId } = 'id' in asset ? asset : await declareAssetIn(sql, userId, asset)
      const plan = await commitments.createPlan(sql, userId, stated(terms), today)
      await linkCommitment(sql, userId, plan.id, { activityId })
      await mirrorPlan(sql, userId, plan.id, assetId)
      return { commitment: shownCommitment(plan) }
    }),
})
