import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { accountFrom, accountOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'

/** Undoes the closing of an account. */
export const reopenAccount = defineEntry({
  name: 'account.reopen',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: accountOutput,
  async run({ sql, context }, { id: accountId }) {
    return accountFrom(await ledger.reopenAccount(sql, context.userId, accountId))
  },
})
