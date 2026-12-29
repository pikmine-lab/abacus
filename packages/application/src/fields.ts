import { NOTE_MAX_LENGTH } from '@abacus/core/domain/note'
import { type CalendarDate, monthOf, parseCalendarDate } from '@abacus/platform'
import * as z from 'zod'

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

function read<T>(parse: (raw: string) => T | null, message: string) {
  return (raw: string, ctx: z.RefinementCtx<string>): T => {
    const value = parse(raw)
    if (value !== null) return value
    ctx.addIssue({ code: 'custom', message })
    return z.NEVER
  }
}

export const id = z.uuid().max(36)

/** A day of the calendar, written YYYY-MM-DD. */
export const day = z.string().max(10).transform(read(dayOf, 'Not a day of the calendar, written YYYY-MM-DD'))

/** A month, written YYYY-MM. A whole day is taken for its month, whatever its number. */
export const month = z
  .string()
  .max(10)
  .regex(/^\d{4}-\d{2}(-\d{2})?$/)
  .transform(
    read((raw) => {
      const first = dayOf(`${raw.slice(0, 7)}-01`)
      return first && monthOf(first)
    }, 'Not a month of the calendar, written YYYY-MM'),
  )

/** An amount above zero, as a text: 10 digits before the point, 8 after. */
export const amount = z
  .string()
  .max(19)
  .regex(/^\d{1,10}(\.\d{1,8})?$/)
  .regex(/[1-9]/, 'Not above zero')

/** The same, zero and negative allowed. */
export const signedAmount = z
  .string()
  .max(20)
  .regex(/^-?\d{1,10}(\.\d{1,8})?$/)

/** What something is called, without the spaces around it. */
export const name = text.trim().min(1).max(200)

export const note = text.max(10_000)

/** The note of a balance check, bounded as packages/core bounds it: an emoji counts for one. */
export const checkNote = text
  .refine((value) => [...value].length <= NOTE_MAX_LENGTH, `At most ${NOTE_MAX_LENGTH} characters`)
  .meta({ maxLength: NOTE_MAX_LENGTH })
