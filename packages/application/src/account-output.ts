import type { Account } from '@abacus/ledger'
import type { CalendarDate } from '@abacus/platform'
import * as z from 'zod'
import { ACCOUNT_BEHAVIORS } from './vocabulary.ts'

/** What the entries on accounts, cards and statements answer with. */

export const amountOutput = z.object({ amount: z.string(), currency: z.string() })

export const dayOutput = z.custom<CalendarDate>((value) => typeof value === 'string')

export const accountOutput = z.object({
  id: z.string(),
  name: z.string(),
  institution: z.string().nullable(),
  behavior: z.enum(ACCOUNT_BEHAVIORS),
  currency: z.string(),
  /** What the account already held on `openedOn`, before anything was declared. */
  openingBalance: amountOutput,
  openedOn: dayOutput.nullable(),
  closedOn: dayOutput.nullable(),
})

export const accountFrom = ({ openingBalance, ...account }: Account): z.input<typeof accountOutput> => ({
  ...account,
  openingBalance: { amount: openingBalance, currency: account.currency },
})
