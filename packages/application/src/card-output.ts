import type { Card, Statement } from '@abacus/ledger'
import type { CalendarDate } from '@abacus/platform'
import * as z from 'zod'
import { amountOutput, dayOutput } from './account-output.ts'
import { refusedWith } from './entry.ts'
import { DAY_SHIFTS, type DayShift, DEBIT_MODES } from './vocabulary.ts'

/** What the entries on cards and statements take in common, and answer with. */

const isDayOfMonth = (value: number) => Number.isInteger(value) && value >= 1 && value <= 31

export const dayOfMonth = z
  .number()
  .refine(isDayOfMonth, refusedWith('bad_card_day', 'A day of the month goes from 1 to 31'))
  .meta({ minimum: 1, maximum: 31 })

export const dayShift = z
  .custom<DayShift>(
    (value) => DAY_SHIFTS.some((shift) => shift === value),
    refusedWith('bad_card_shift', `A weekend rule is one of ${DAY_SHIFTS.join(', ')}`),
  )
  .meta({ enum: [...DAY_SHIFTS] })

export const cardOutput = z.object({
  id: z.string(),
  name: z.string(),
  accountId: z.string(),
  /** The month printed on the card, as its first day: it works through its last. */
  expiryMonth: dayOutput,
  debitMode: z.enum(DEBIT_MODES),
  /** The schedule of a deferred card; null on an immediate one. */
  statementDay: z.number().nullable(),
  statementShift: z.enum(DAY_SHIFTS).nullable(),
  debitDay: z.number().nullable(),
  debitShift: z.enum(DAY_SHIFTS).nullable(),
}) satisfies z.ZodType<Omit<Card, 'userId'>>

export const statementOutput = z.object({
  id: z.string(),
  /** The day that closes the cycle. */
  cutOffOn: dayOutput,
  /** The debit the schedule of the card expects. */
  dueOn: dayOutput,
  /** The day the bank debited it, once validated. */
  debitedOn: dayOutput.nullable(),
  /** What its purchases add up to, net of what merchants gave back. */
  amount: amountOutput,
  purchases: z.number(),
  /** The cut-off has passed: no purchase joins this cycle any more. */
  closed: z.boolean(),
  /** The bank should have debited it by now, and nobody has said it did. */
  toValidate: z.boolean(),
})

export const statementFrom = (
  statement: Statement,
  currency: string,
  today: CalendarDate,
): z.input<typeof statementOutput> => ({
  ...statement,
  amount: { amount: statement.amount, currency },
  closed: statement.cutOffOn < today,
  toValidate: statement.debitedOn === null && statement.dueOn <= today,
})
