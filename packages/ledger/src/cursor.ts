import { createHash } from 'node:crypto'
import { type CalendarDate, parseCalendarDate } from '@abacus/kernel'
import { Refusal } from '@abacus/platform'
import type { MovementSort } from './vocabulary.ts'

/**
 * Where a page of movements stopped, as the text that asks for the following
 * one. Only this module reads it: whoever holds one passes it back untouched.
 *
 * It is a place in the list and not a movement, so what is recorded, corrected
 * or deleted in between moves nothing else.
 */
export interface Position {
  /** What the list is sorted on, as a text: null for a movement that has none, and when that is the day. */
  key: string | null
  day: CalendarDate
  /** The microsecond it was recorded, counted from 1970: a date of JavaScript stops at the millisecond. */
  recordedAt: string
  id: string
}

/** The order, the day, the instant, the id, then the key when there is one, which may hold anything. */
const SHAPE =
  /^([a-z]+\.(?:asc|desc))\.(\d{4}-\d{2}-\d{2})\.(\d{1,16})\.([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?:\.(.*))?$/s

const AMOUNT = /^\d{1,10}\.\d{2}$/

const orderOf = ({ field, direction }: MovementSort) => `${field}.${direction}`

const DIGEST_LENGTH = 8

/**
 * What tells a cursor cut or altered on its way, which would otherwise start a
 * page elsewhere without a word. It protects nothing: a cursor only ever gives
 * a place in the list of the person who asks.
 */
const digestOf = (text: string) =>
  createHash('sha256').update(text).digest('base64url').slice(0, DIGEST_LENGTH)

export function cursorAt(sort: MovementSort, { key, day, recordedAt, id }: Position): string {
  const text = [orderOf(sort), day, recordedAt, id, ...(key === null ? [] : [key])].join('.')
  return Buffer.from(text).toString('base64url') + digestOf(text)
}

/** Whether a key is one the sort gives: anything else would stop the query. */
function belongsTo({ field }: MovementSort, key: string | null): boolean {
  if (field === 'date') return key === null
  if (field === 'amount') return key !== null && AMOUNT.test(key)
  return !key?.includes('\0')
}

/** Refuses with `bad_cursor` what no page gave, or gave for another order. */
export function positionIn(cursor: string, sort: MovementSort): Position {
  const text = Buffer.from(cursor.slice(0, -DIGEST_LENGTH), 'base64url').toString()
  const [, order, on = '', recordedAt = '', id = '', key = null] = SHAPE.exec(text) ?? []
  // The calendar of the kernel has a year 0, that of Postgres does not.
  const day = on.startsWith('0000') ? null : parseCalendarDate(on)
  const position = day && order === orderOf(sort) && belongsTo(sort, key) && { key, day, recordedAt, id }
  // Written again, it has to be the same: decoding alone skips what it cannot read.
  if (!position || cursorAt(sort, position) !== cursor)
    throw new Refusal(
      'bad_cursor',
      'Not a place in this list of movements: pass `next` back, with the same sort',
    )
  return position
}
