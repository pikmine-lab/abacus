import { Refusal, type RefusalCode } from '@abacus/application'
import { NOTE_MAX_LENGTH } from '@abacus/application/vocabulary'
import { DomainError } from '@abacus/core/domain/errors'
import type { SortChoice } from '@abacus/core/domain/sort'
import * as z from 'zod'
import { GUIDANCE, REFUSALS } from '../refusals.ts'

export type ToolResult = {
  content: { type: 'text'; text: string }[]
  isError?: boolean
  /** The code of a refusal: what stays the same when its text is reworded. */
  _meta?: { code: RefusalCode }
}

export function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 1) }] }
}

export function fail(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/**
 * Optional text fields where the AI says "no value" by passing "none": a
 * correction clears the field, a filter selects what carries none.
 */
export function clearable(value: string | undefined): string | null | undefined {
  return value === undefined ? undefined : value.toLowerCase() === 'none' ? null : value
}

/**
 * The refusals of the register that are read as the ledger words them: it names
 * the day and the card, which is what corrects the call.
 */
const SAID_WITH_THEIR_DAY: ReadonlySet<RefusalCode> = new Set<RefusalCode>([
  'statement_debit_ahead',
  'statement_debit_before_cut_off',
])

/**
 * What the AI reads for a refusal, whichever layer it comes from. A batch puts
 * it on the line that was refused. Anything else is a bug, and is thrown again.
 */
export function lineError(e: unknown): string {
  if (e instanceof Refusal) return SAID_WITH_THEIR_DAY.has(e.code) ? e.message : REFUSALS[e.code]
  if (e instanceof DomainError) return GUIDANCE[e.code] ?? e.message
  throw e
}

function toFailure(e: unknown): ToolResult {
  const failure = fail(lineError(e))
  return e instanceof Refusal ? { ...failure, _meta: { code: e.code } } : failure
}

export async function run(handler: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await handler()
  } catch (e) {
    return toFailure(e)
  }
}

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe('Date in YYYY-MM-DD format')

/**
 * A free note, bounded as the services bound it: in characters, so an emoji
 * counts once (zod's max counts UTF-16 units, and would refuse what the web keeps).
 */
export const freeNote = z
  .string()
  .refine((text) => [...text].length <= NOTE_MAX_LENGTH, `At most ${NOTE_MAX_LENGTH} characters`)
  .meta({ maxLength: NOTE_MAX_LENGTH })

/** The longest window a day-by-day series answers in one call: a year of days, leap day included. */
export const MAX_WINDOW_DAYS = 366

const dayIndex = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000

/** Why a day-by-day window cannot be answered in one call; null when it can. */
export function windowProblem(from: string, to: string): string | null {
  if (from > to) return `from (${from}) comes after to (${to}).`
  if (dayIndex(to) - dayIndex(from) + 1 > MAX_WINDOW_DAYS)
    return `At most ${MAX_WINDOW_DAYS} days per call: split ${from}..${to} in several calls.`
  return null
}

/**
 * How a list tool takes the way its order runs. Absent, the criterion decides:
 * a figure and a past date open on the biggest and the most recent, a name on
 * A to Z, a deadline on the soonest, which is what a caller asking for
 * "the biggest expenses" means without saying it.
 */
export const sortDirection = z
  .enum(['asc', 'desc'])
  .optional()
  .describe("Which way the criterion runs. Absent: the criterion's own default")

/**
 * The order a list came back in, repeated in the answer. A list is nearly
 * always cut by a limit, so the order decides which rows are in it at all:
 * without this, ten movements could be the ten biggest or the ten most recent
 * and nothing in the answer would say which.
 */
export function orderedBy<Field extends string>(sort: SortChoice<Field>): string {
  return `${sort.field} ${sort.direction}`
}
