import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { accountFrom, accountOutput, amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'

/**
 * Every account of the person, closed ones included, by name: its balance as of
 * today, and how far it can be trusted.
 */
export const accounts = defineEntry({
  name: 'accounts',
  kind: 'query',
  access: 'owner',
  input: z.object({}),
  output: z.array(
    accountOutput.extend({
      balance: amountOutput,
      lastCheck: z
        .object({
          checkedOn: dayOutput,
          /** What the check still leaves unexplained: zero once an adjustment settles its gap. */
          openGap: amountOutput,
        })
        .nullable(),
      /** Whether its balance needs a check: never checked, or not for too long. */
      stale: z.boolean(),
    }),
  ),
  async run({ sql, context: { userId, today } }) {
    const [listed, checks] = await Promise.all([
      ledger.listAccounts(sql, userId, today),
      ledger.latestChecks(sql, userId, today),
    ])
    return listed.map(({ balance, ...account }) => {
      const { currency } = account
      const check = checks.get(account.id)
      return {
        ...accountFrom(account),
        balance: { amount: balance, currency },
        lastCheck: check
          ? { checkedOn: check.checkedOn, openGap: { amount: check.openGap, currency } }
          : null,
        stale: check?.stale ?? true,
      }
    })
  },
})
