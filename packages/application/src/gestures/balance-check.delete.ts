import { releaseMovement } from '@abacus/core/services/movementLinks'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'

/**
 * Deletes a check, and the adjustment that settled its gap, once what is tied
 * to that movement is released. Refuses with `refunded_movement` while another
 * movement pays one of its shares back.
 */
export const deleteBalanceCheck = defineEntry({
  name: 'balance-check.delete',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: z.void(),
  async run({ sql, context: { userId } }, { id }) {
    const { adjustmentId } = await ledger.checkOf(sql, userId, id)
    if (adjustmentId !== null) await throughLegacy(() => releaseMovement(sql, userId, adjustmentId))
    await ledger.deleteBalanceCheck(sql, userId, id)
  },
})
