import * as ledger from '@abacus/ledger'
import { setMovementShares } from '@abacus/recoveries'
import * as z from 'zod'
import { checkFrom, checkOutput } from '../check-output.ts'
import { defineEntry } from '../entry.ts'
import { checkNote, day, id, signedAmount } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { stated } from '../stated.ts'
import { movementBefore, releaseMovement, tie } from './movement.shared.ts'

/**
 * Corrects a check, which is checking again: its gap is measured against the
 * entries as they are now. What is absent keeps its value, a null note clears it.
 *
 * The adjustment that settled the gap follows. Realigned on the new one, what
 * is tied to it is checked against what it has become; with nothing left to
 * settle it goes, once what is tied to it is released. Refused for any reason,
 * the check and its adjustment stay as they were.
 */
export const correctBalanceCheck = defineEntry({
  name: 'balance-check.correct',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    id,
    declaredBalance: signedAmount.optional(),
    checkedOn: day.optional(),
    note: checkNote.nullable().optional(),
  }),
  output: z.object({
    check: checkOutput,
    /** What became of the adjustment that settled the previous gap. */
    adjustment: z.enum(['realigned', 'removed', 'none']),
  }),
  run: ({ sql, context: { userId } }, { id, ...said }) =>
    throughLegacy(async () => {
      const edit = stated(said)
      const { adjustmentId, becomes } = await ledger.planCheckCorrection(sql, userId, id, edit)
      // The check is held, then its adjustment, before what is tied to it is read or released.
      await ledger.holdMovements(sql, userId, [adjustmentId], { toDelete: becomes === 'removed' })
      const before = adjustmentId === null ? null : await movementBefore(sql, userId, adjustmentId)
      if (before && becomes === 'removed') await releaseMovement(sql, userId, before.id)
      const { check, adjustment } = await ledger.correctBalanceCheck(sql, userId, id, edit)
      // The balance is read again to correct: what was declared in between may have changed the plan.
      if (before && (adjustment === null) !== (becomes === 'removed'))
        throw new Error(`The account moved while its check ${id} was corrected`)
      if (before && adjustment) {
        await tie(sql, userId, adjustment, {}, before)
        await setMovementShares(sql, userId, adjustment, undefined)
      }
      return { check: checkFrom(check), adjustment: becomes }
    }),
})
