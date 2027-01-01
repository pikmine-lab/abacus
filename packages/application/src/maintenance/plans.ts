import { planLinks } from '@abacus/core/services/commitmentLinks'
import { alignPlans } from '@abacus/investments'
import { inTransaction, logEvent } from '@abacus/platform'

/**
 * Brings the asset each scheduled placement buys to what an image that knows only
 * the column of the commitment recorded there. That image serves on the migrated
 * database while the next one is deployed, and again after a roll back, so this
 * runs each time an interface starts.
 *
 * All or nothing, and changing nothing when there is nothing to catch up. The table
 * lacks the asset of a placement, or holds the one it bought before: no placement
 * ever buys nothing. The commitments are held first, so this sees what a gesture
 * wrote or nothing of it, and two starts at once write each link once. What that
 * image writes once this has begun is left to the next start, or to the gesture that
 * comes to it first. The log names the people whose placements differed, never what
 * they buy.
 *
 * It goes away with `commitments.commitment.asset_id`, in the last step of issue #192.
 */
export async function catchUpPlans(): Promise<{ created: number; corrected: number }> {
  const done = { created: 0, corrected: 0 }
  const concerned = await inTransaction(async (tx) => {
    const people: string[] = []
    for (const [userId, links] of Map.groupBy(await planLinks(tx), (link) => link.userId)) {
      const { created, corrected } = await alignPlans(tx, links)
      if (created + corrected > 0) people.push(userId)
      done.created += created
      done.corrected += corrected
    }
    return people
  })
  for (const userId of concerned) logEvent('plans_caught_up', { userId })
  return done
}
