import { cashGaps, closeCashGap, holdOperations } from '@abacus/core/services/investments'
import { deleteCashEntry } from '@abacus/ledger'
import { inTransaction, logEvent } from '@abacus/platform'

/**
 * Gives each investment operation the entry of the cash it moved, where an
 * image that does not write entries recorded, corrected or deleted it alone.
 * That image serves on the migrated database while the next one is deployed,
 * and again after a roll back, so this runs each time an interface starts.
 *
 * All or nothing, and changing nothing when there is nothing to catch up. The
 * operations are held first: a gesture writes an operation and its entry in one
 * transaction, so this sees both or neither. The log names the people whose
 * entries changed, never an amount.
 *
 * It goes away with step 6 of issue #192, once the operations have joined their
 * module and no image that ignores the entries can be put back.
 */
export async function catchUpCashEntries(): Promise<{ created: number; corrected: number; removed: number }> {
  const { gaps, ...done } = await inTransaction(async (tx) => {
    await holdOperations(tx)
    const gaps = await cashGaps(tx)
    const done = { created: 0, corrected: 0, removed: 0 }
    for (const { userId, operationId, cashEntryId } of gaps) {
      if (operationId) {
        await closeCashGap(tx, userId, operationId)
        done[cashEntryId ? 'corrected' : 'created']++
      } else if (cashEntryId) {
        await deleteCashEntry(tx, userId, cashEntryId)
        done.removed++
      }
    }
    return { gaps, ...done }
  })
  for (const userId of new Set(gaps.map((gap) => gap.userId))) logEvent('cash_entries_caught_up', { userId })
  return done
}
