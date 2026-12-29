import { NOTE_MAX_LENGTH } from '@abacus/core/domain/note'
import { type CalendarDate, monthOf, parseCalendarDate } from '@abacus/platform'
import * as z from 'zod'
import { refusedWith } from './entry.ts'

/**
 * The fields entries share, each with its bounds. An entry takes one of these
 * rather than its own text or number: two entries never read a day, an amount
 * or a name two ways.
 */

/** An amount as an entry gives it: exact, in plain decimals, never without its currency. */
export interface Amount {
  amount: string
  currency: string
}

/** Refused here: the database cannot store this character, and would fail without saying where it is. */
const text = z.string().refine((value) => !value.includes('\0'), 'The null character is not a text')

/** The day, or null. The calendar of the kernel has a year 0, that of Postgres does not. */
function dayOf(raw: string): CalendarDate | null {
  return raw.startsWith('0000') ? null : parseCalendarDate(raw)
}

export const id = z.uuid().max(36)

/** A day of the calendar, written YYYY-MM-DD. */
export const day = z
  .string()
  .max(10)
  .transform((raw, ctx): CalendarDate => {
    const read = dayOf(raw)
    if (read) return read
    ctx.addIssue({ code: 'custom', message: 'Not a day of the calendar, written YYYY-MM-DD' })
    return z.NEVER
  })

const MONTH_OR_DAY = /^\d{4}-\d{2}(-\d{2})?$/

/**
 * A month, written YYYY-MM. A whole day is taken for its month, whatever its
 * number. Its length is only said, not checked first: any other text is
 * refused as a month, however long.
 */
export const month = z
  .string()
  .meta({ maxLength: 10 })
  .transform((raw, ctx) => {
    const first = MONTH_OR_DAY.test(raw) ? dayOf(`${raw.slice(0, 7)}-01`) : null
    if (first) return monthOf(first)
    ctx.addIssue({
      code: 'custom',
      ...refusedWith('bad_month', 'Not a month of the calendar, written YYYY-MM'),
    })
    return z.NEVER
  })

/**
 * 10 digits before the point, what the columns hold, and 324 after: the most a
 * JavaScript number can have, so that none is refused for what a division left
 * (33.333333333333336). Nothing is rounded here. The module rounds, once:
 * 1.0049999999 cut to 8 decimals, then to the cent, would gain a cent.
 */
const DECIMAL = /^-?\d{1,10}(\.\d{1,324})?$/
const DECIMAL_LENGTH = 1 + 10 + 1 + 324

const isAboveZero = (value: string) => !value.startsWith('-') && /[1-9]/.test(value)

/** An amount as a text, zero and negative allowed. */
export const signedAmount = z.string().max(DECIMAL_LENGTH).regex(DECIMAL)

/** An amount above zero. */
export const amount = signedAmount.refine(isAboveZero, refusedWith('bad_amount', 'Not above zero'))

/** What someone owes on a share: an amount above zero, refused by codes of its own. */
export const shareAmount = z
  .string()
  .refine(
    (value) => value.length <= DECIMAL_LENGTH && DECIMAL.test(value),
    refusedWith('advance_needs_amount', 'Not an amount'),
  )
  .refine(isAboveZero, refusedWith('advance_amount_invalid', 'Not above zero'))
  .meta({ maxLength: DECIMAL_LENGTH })

/** What something is called, without the spaces around it. */
export const name = text.trim().min(1).max(200)

export const note = text.max(10_000)

/** The note of a balance check, bounded as packages/core bounds it: an emoji counts for one. */
export const checkNote = text
  .refine(
    (value) => [...value].length <= NOTE_MAX_LENGTH,
    refusedWith('note_too_long', `At most ${NOTE_MAX_LENGTH} characters`),
  )
  .meta({ maxLength: NOTE_MAX_LENGTH })
