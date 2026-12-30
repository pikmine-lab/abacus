import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { statementFrom, statementOutput } from '../card-output.ts'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'

/** Every statement of a card, most recent cycle first. */
export const cardStatements = defineEntry({
  name: 'card-statements',
  kind: 'query',
  access: 'owner',
  input: z.object({ cardId: id }),
  output: z.object({
    statements: z.array(statementOutput),
    /** The one a validation is about when it names none: the oldest closed cycle still waiting for its debit. */
    proposed: z.string().nullable(),
  }),
  async run({ sql, context: { userId, today } }, { cardId }) {
    const { accountId } = await ledger.cardOf(sql, userId, cardId)
    const { currency } = await ledger.accountOf(sql, userId, accountId)
    const listed = await ledger.cardStatements(sql, userId, cardId)
    const statements = listed.map((statement) => statementFrom(statement, currency, today))
    const proposed = statements.findLast(({ closed, debitedOn }) => closed && debitedOn === null)
    return { statements, proposed: proposed?.id ?? null }
  },
})
