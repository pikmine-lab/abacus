import * as commitments from '@abacus/commitments'
import { linkCommitment, mirrorPlan } from '@abacus/core/services/commitmentLinks'
import { catchUpLinks } from '@abacus/core/services/movementLinks'
import { attachPlan } from '@abacus/investments'
import { holdAccounts } from '@abacus/ledger'
import { Refusal } from '@abacus/platform'
import { setCommitmentShares } from '@abacus/recoveries'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { stated } from '../stated.ts'
import { assetIdOf, assetRef } from './asset.shared.ts'
import {
  commitmentShares,
  commitmentWithActors,
  corrected,
  periodUnit,
  sharesOf,
  shownCommitment,
} from './commitment.shared.ts'
import { actorRef, actorsNamed } from './movement.shared.ts'

/** An account that is missing is refused by the module, in its turn among the faults of a correction. */
function leftToRefuse(error: unknown): void {
  if (!(error instanceof Refusal)) throw error
}

/**
 * Corrects what a commitment says of itself, from its next occurrence on: what
 * is absent keeps its value, null clears it. What it already produced stays as
 * it happened. Its amount and its account change on a day, by gestures of their
 * own. Refused for any reason, it stays as it was, and neither an actor nor an
 * asset is created.
 */
export const editCommitment = defineEntry({
  name: 'commitment.edit',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    id,
    label: corrected.label.optional(),
    actor: actorRef.optional(),
    /** Subscription only: null once nothing locks it in. */
    engagedUntil: day.nullable().optional(),
    /** Investment plan only: the account it feeds, and what it buys there. */
    targetAccountId: id.optional(),
    asset: assetRef.optional(),
    /** Null for a direct debit. */
    cardId: id.nullable().optional(),
    categoryId: id.nullable().optional(),
    activityId: id.nullable().optional(),
    periodUnit: periodUnit.optional(),
    periodCount: corrected.periodCount.optional(),
    /** Restated whole: who is left out owes nothing from now on, null drops them all. */
    refundShares: commitmentShares.nullable().optional(),
  }),
  output: commitmentWithActors,
  async run({ sql, context }, { id, actor, activityId, asset, refundShares, ...edit }) {
    const { userId, today } = context
    const { kind } = await commitments.holdCommitment(sql, userId, id, today)
    const actors = actorsNamed(sql, userId)
    const said = stated({ ...edit, actorId: actor && (await actors.idOf(actor)) })
    // The module knows nothing of assets.
    if (asset && kind !== 'investment_plan')
      throw new Refusal('not_a_placement', 'Only a scheduled placement buys an asset')
    const assetId = asset && (await assetIdOf(sql, userId, asset))
    // The account it is to feed stays an investment one until the correction is kept.
    if (edit.targetAccountId) await holdAccounts(sql, userId, [edit.targetAccountId]).catch(leftToRefuse)
    const commitment = await commitments.editCommitment(sql, userId, id, said, today)
    await throughLegacy(async () => {
      await linkCommitment(sql, userId, id, { activityId })
      if (assetId) {
        await attachPlan(sql, userId, id, assetId)
        await mirrorPlan(sql, userId, id, assetId)
      }
      if (refundShares === undefined) return
      const owed = await sharesOf(actors, refundShares ?? [])
      await catchUpLinks(sql, userId, { commitmentIds: [id] })
      await setCommitmentShares(sql, userId, commitment, owed, today)
    })
    return { commitment: shownCommitment(commitment), createdActors: actors.created }
  },
})
