import * as ledger from '@abacus/ledger'
import { compact } from '@abacus/platform'
import * as z from 'zod'
import { accountFrom, accountOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day, name, signedAmount } from '../fields.ts'
import { ACCOUNT_BEHAVIORS } from '../vocabulary.ts'

/** Declares an account with the money it already holds, which counts from the day it opened. */
export const createAccount = defineEntry({
  name: 'account.create',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    name,
    behavior: z.enum(ACCOUNT_BEHAVIORS),
    institution: name.nullish(),
    openingBalance: signedAmount.optional(),
    openedOn: day.nullish(),
  }),
  output: accountOutput,
  async run({ sql, context }, input) {
    return accountFrom(await ledger.createAccount(sql, context.userId, compact(input) as ledger.NewAccount))
  },
})
