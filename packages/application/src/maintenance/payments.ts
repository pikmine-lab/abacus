import { recordPayment } from '@abacus/commitments'
import { unpaidLinks } from '@abacus/core/services/movementLinks'
import { inTransaction, logEvent } from '@abacus/platform'
import { catchUpCashEntries } from './cash-entries.ts'
import { catchUpRecoveries } from './recoveries.ts'

/**
 * Records which commitment each movement paid, where an image that knows only
 * the column of the movement wrote it alone. That image serves on the migrated
 * database while the next one is deployed, and again after a roll back, so this
 * runs each time an interface starts.
 *
 * All or nothing, and changing nothing when there is nothing to catch up. A
 * link is only ever missing: no image moves a movement to another commitment,
 * and a movement deleted takes its payment with it. Two starts at once may both
 * find the same one, and write it once. What that image writes once this has
 * begun is left to the next start. The log names the people whose payments
 * were missing, never an amount.
 *
 * It goes away with `ledger.movement.commitment_id`, after step 8 of issue #192.
 */
export async function catchUpPayments(): Promise<{ created: number }> {
  const missing = await inTransaction(async (tx) => {
    const links = await unpaidLinks(tx)
    for (const { userId, commitmentId, movementId } of links)
      await recordPayment(tx, userId, commitmentId, movementId)
    return links
  })
  for (const userId of new Set(missing.map((link) => link.userId))) logEvent('payments_caught_up', { userId })
  return { created: missing.length }
}

/** What an interface does before it answers. What fails is thrown: it cannot say it is ready. */
export async function catchUp(): Promise<void> {
  await catchUpCashEntries()
  await catchUpPayments()
  await catchUpRecoveries()
}
