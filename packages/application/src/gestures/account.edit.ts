import { plansFeeding } from '@abacus/commitments'
import * as ledger from '@abacus/ledger'
import { compact } from '@abacus/platform'
import * as z from 'zod'
import { accountFrom, accountOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day, id, name, signedAmount } from '../fields.ts'
import { ACCOUNT_BEHAVIORS } from '../vocabulary.ts'

/**
 * Corrects what an account says about itself. What is absent keeps its value, null
 * clears it. One that a placement feeds, stopped or not, stays an investment account.
 */
export const editAccount = defineEntry({
  name: 'account.edit',
  kind: 'gesture',
  access: 'owner',
  input: z.object({
    id,
    name: name.optional(),
    behavior: z.enum(ACCOUNT_BEHAVIORS).optional(),
    institution: name.nullish(),
    openingBalance: signedAmount.optional(),
    openedOn: day.nullish(),
  }),
  output: accountOutput,
  async run({ sql, context: { userId } }, { id: accountId, ...input }) {
    const edit = compact(input) as ledger.AccountEdit
    const plans = () => plansFeeding(sql, userId, accountId)
    return accountFrom(await ledger.editAccount(sql, userId, accountId, edit, { plans }))
  },
})
