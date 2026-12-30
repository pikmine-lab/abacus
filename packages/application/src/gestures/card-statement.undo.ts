import * as z from 'zod'
import { statementOutput } from '../card-output.ts'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { stateDebit } from './card-statement.validate.ts'

/** Takes a statement back to waiting for its debit, off the balances. */
export const undoStatement = defineEntry({
  name: 'card-statement.undo',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: statementOutput,
  run: ({ sql, context }, { id: statementId }) => stateDebit(sql, context, statementId, null),
})
