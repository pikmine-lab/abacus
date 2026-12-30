import type { Check } from '@abacus/ledger'
import * as z from 'zod'
import { amountOutput, dayOutput } from './account-output.ts'

/** What the entries on balance checks answer with. */
export const checkOutput = z.object({
  id: z.string(),
  accountId: z.string(),
  checkedOn: dayOutput,
  /** What the bank showed. */
  declaredBalance: amountOutput,
  /** What the entries added up to when the check was taken, or last corrected. */
  computedBalance: amountOutput,
  /** Declared minus computed: zero when the books matched the bank that day. */
  gap: amountOutput,
  /** What the check still leaves unexplained: zero once an adjustment settles its gap. */
  openGap: amountOutput,
  note: z.string().nullable(),
  /** The movement that settles the gap. */
  adjustmentId: z.string().nullable(),
})

/** The ledger checks every balance in euros. */
const euros = (amount: string) => ({ amount, currency: 'EUR' })

export const checkFrom = (check: Check): z.input<typeof checkOutput> => ({
  ...check,
  declaredBalance: euros(check.declaredBalance),
  computedBalance: euros(check.computedBalance),
  gap: euros(check.gap),
  openGap: euros(check.openGap),
})
