import * as investments from '@abacus/investments'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'

/** Deletes an operation that never happened, and the money it moved with it. */
export const deleteOperation = defineEntry({
  name: 'operation.delete',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: z.void(),
  async run({ sql, context: { userId } }, { id }) {
    const entryId = await investments.deleteOperation(sql, userId, id)
    await ledger.deleteCashEntry(sql, userId, entryId)
  },
})
