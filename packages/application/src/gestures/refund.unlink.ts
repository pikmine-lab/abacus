import { holdPaidBy } from '@abacus/commitments'
import { mirrorRecovery, relinkOthers } from '@abacus/core/services/movementLinks'
import * as ledger from '@abacus/ledger'
import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { movementOutput, shown } from './movement.shared.ts'

/**
 * Takes an income off the share it pays back, or off the commitment it was
 * received for: it is a plain income again, and the share is owed again. One tied
 * to neither stays as it is.
 *
 * It is a correction of the movement like any other, so all the rest of it is
 * checked again: refused while its account or its activity was closed before it, or
 * while its activity reclaims no VAT, as `movement.correct` refuses it.
 */
export const unlinkRefund = defineEntry({
  name: 'refund.unlink',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ movementId: id }),
  output: z.object({ movement: movementOutput }),
  async run({ sql, context: { userId, today } }, { movementId }) {
    // The commitment first, as every gesture on a movement that paid one.
    await holdPaidBy(sql, userId, [movementId], today)
    const movement = await ledger.correctMovement(sql, userId, movementId, {})
    await recoveries.untie(sql, userId, movementId)
    const none = { refundsShareId: null, reservesCommitmentId: null }
    // Always: the module may not know of a link that only the columns hold.
    await mirrorRecovery(sql, movementId, none)
    const others = await throughLegacy(() => relinkOthers(sql, userId, movement, {}))
    return { movement: shown(movement, { ...others, ...none }) }
  },
})
