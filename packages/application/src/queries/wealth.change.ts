import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { amountOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day } from '../fields.ts'

/**
 * What the wealth of the person gained between two days, after the first and up
 * to the last. Money invested counts as if it had not left its account: buying
 * or selling a holding changes nothing, and what a holding gained is not in it.
 */
export const wealthChange = defineEntry({
  name: 'wealth.change',
  kind: 'query',
  access: 'owner',
  input: z.object({ from: day, to: day }),
  output: amountOutput,
  run: async ({ sql, context: { userId } }, window) => ({
    amount: await ledger.changeBetween(sql, userId, window),
    currency: 'EUR',
  }),
})
