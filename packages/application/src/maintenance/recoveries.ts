import { heldGap, recoveryGaps } from '@abacus/core/services/movementLinks'
import { db, inTransaction, logEvent } from '@abacus/platform'
import { restoreLinks } from '@abacus/recoveries'

/**
 * Brings what each income pays back, or was received for, to what an image that
 * knows only the columns of the movement recorded there. That image serves on the
 * migrated database while the next one is deployed, and again after a roll back, so
 * this runs each time an interface starts.
 *
 * Unlike a payment, such a link is changed and taken away: the tables may lack one,
 * hold another one, or keep one too many. Nothing changes when they agree. Each
 * income is restored in a transaction of its own: nobody who only reads waits for
 * it, and a gesture waits only for the one it is about. One that cannot be restored
 * stops the start and stays as it is, those before it being restored. What that
 * image writes once this has begun is left to the next start, or to the gesture that
 * comes to it first (catchUpLinks). The log names the people whose links differed,
 * never an amount.
 *
 * It goes away with the two columns, after step 8 of issue #192.
 */
export async function catchUpRecoveries(): Promise<{ restored: number }> {
  const restored: string[] = []
  for (const found of await recoveryGaps(db()))
    await inTransaction(async (tx) => {
      const gap = await heldGap(tx, found)
      if (!gap) return
      await restoreLinks(tx, gap.userId, gap.movementId, gap.links)
      restored.push(gap.userId)
    })
  for (const userId of new Set(restored)) logEvent('recoveries_caught_up', { userId })
  return { restored: restored.length }
}
