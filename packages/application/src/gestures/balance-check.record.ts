import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { checkFrom, checkOutput } from '../check-output.ts'
import { defineEntry } from '../entry.ts'
import { checkNote, day, id, signedAmount } from '../fields.ts'
import { stated } from '../stated.ts'

/**
 * Holds the balance read at the bank against what the entries of the account
 * add up to that day, today unless another is given.
 */
export const recordBalanceCheck = defineEntry({
  name: 'balance-check.record',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    accountId: id,
    declaredBalance: signedAmount,
    checkedOn: day.optional(),
    note: checkNote.optional(),
  }),
  output: checkOutput,
  async run({ sql, context: { userId, today } }, { checkedOn = today, ...said }) {
    return checkFrom(await ledger.recordBalanceCheck(sql, userId, stated({ ...said, checkedOn })))
  },
})
