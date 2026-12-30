import * as ledger from '@abacus/ledger'
import type { CalendarDate, Executor } from '@abacus/platform'
import * as z from 'zod'
import { statementFrom, statementOutput } from '../card-output.ts'
import { type Context, defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'

/** States the debit of a statement, or takes it back with null, and answers with the statement as it now is. */
export async function stateDebit(
  sql: Executor,
  { userId, today }: Context,
  statementId: string,
  debitedOn: CalendarDate | null,
): Promise<z.input<typeof statementOutput>> {
  const statement = await ledger.confirmStatement(sql, userId, statementId, debitedOn, today)
  const { accountId } = await ledger.cardOf(sql, userId, statement.cardId)
  const { currency } = await ledger.accountOf(sql, userId, accountId)
  return statementFrom(statement, currency, today)
}

/** Says the day the bank debited a statement: every purchase of its cycle moves onto it. Said again, it corrects it. */
export const validateStatement = defineEntry({
  name: 'card-statement.validate',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, debitedOn: day }),
  output: statementOutput,
  run: ({ sql, context }, { id: statementId, debitedOn }) => stateDebit(sql, context, statementId, debitedOn),
})
