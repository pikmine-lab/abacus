import { holdPaidBy } from '@abacus/commitments'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { throughLegacy } from '../legacy.ts'
import { releaseMovement } from './movement.shared.ts'

/**
 * Deletes a movement, once what is tied to it is released: its shares go with
 * it, the installment it settled is owed again. Refuses with
 * `refunded_movement` while another movement pays one of its shares back.
 */
export const deleteMovement = defineEntry({
  name: 'movement.delete',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: z.void(),
  async run({ sql, context: { userId, today } }, { id }) {
    // The commitment first: a revised schedule holds it, then the movements that paid it.
    await holdPaidBy(sql, userId, [id], today)
    await ledger.holdMovements(sql, userId, [id], { toDelete: true })
    await throughLegacy(() => releaseMovement(sql, userId, id))
    await ledger.deleteMovement(sql, userId, id)
  },
})
