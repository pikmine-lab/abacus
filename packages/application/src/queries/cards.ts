import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { cardOutput, statementFrom, statementOutput } from '../card-output.ts'
import { defineEntry } from '../entry.ts'

/** The cards of the person, by name, each with what it still owes its account and what it paid. */
export const cards = defineEntry({
  name: 'cards',
  kind: 'query',
  access: 'owner',
  input: z.object({}),
  output: z.array(
    cardOutput.extend({
      /** The statements with no debit day stated yet, oldest cycle first. */
      pending: z.array(statementOutput),
      /** What those add up to: bought, and still on the account. */
      owed: amountOutput,
      /** This month, by the day of each purchase, whatever day the bank debits it. */
      paidThisMonth: amountOutput,
      /** The debit expected of the oldest statement that waits. */
      nextDebitOn: dayOutput.nullable(),
      expired: z.boolean(),
      /** Works today, and no longer after next month. */
      expiring: z.boolean(),
    }),
  ),
  async run({ sql, context: { userId, today } }) {
    const [listed, accounts] = await Promise.all([
      ledger.listCards(sql, userId, today),
      ledger.listAccounts(sql, userId, today),
    ])
    const currencies = new Map(accounts.map((account) => [account.id, account.currency]))
    return listed.flatMap(({ pending, owed, paidThisMonth, ...card }) => {
      const currency = currencies.get(card.accountId)
      // Declared since the accounts were read, on an account they do not hold.
      if (!currency) return []
      return [
        {
          ...card,
          pending: pending.map((statement) => statementFrom(statement, currency, today)),
          owed: { amount: owed, currency },
          paidThisMonth: { amount: paidThisMonth, currency },
        },
      ]
    })
  },
})
