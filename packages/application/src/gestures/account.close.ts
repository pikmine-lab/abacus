import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { accountFrom, accountOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'

/** Closes an account on the day given, today without one. Its history stays. */
export const closeAccount = defineEntry({
  name: 'account.close',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, closedOn: day.optional() }),
  output: accountOutput,
  async run({ sql, context }, { id: accountId, closedOn = context.today }) {
    return accountFrom(await ledger.closeAccount(sql, context.userId, accountId, closedOn))
  },
})
