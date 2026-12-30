/**
 * Counting on the calendar: days, months, weekdays. Computed on `Date` in UTC
 * and never through Temporal, which some browsers do not have: components load
 * this file. A `Date` here is a day at midnight UTC and stays in this file.
 */
import type { CalendarDate } from './date.ts'

/** A month of the calendar, written `YYYY-MM`. */
export type Month = string & { readonly __brand: 'Month' }

/** From 0 for Sunday to 6 for Saturday. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6

export type PeriodUnit = 'week' | 'month' | 'year'

const DAY_MS = 86_400_000
const FOUR_DIGIT_YEAR = /^\d{4}-/

/** The day as text. Past the year 9999 it would no longer be `YYYY-MM-DD`, nor sort as one. */
function written(day: Date): CalendarDate {
  const iso = day.toISOString()
  if (!FOUR_DIGIT_YEAR.test(iso)) throw new RangeError('The calendar goes from the year 0000 to 9999')
  return iso.slice(0, 10) as CalendarDate
}

export function monthOf(date: CalendarDate): Month {
  return date.slice(0, 7) as Month
}

export function firstDayOf(month: Month): CalendarDate {
  return `${month}-01` as CalendarDate
}

export function endOfMonth(month: Month): CalendarDate {
  const day = new Date(firstDayOf(month))
  // Day 0 of the next month.
  day.setUTCMonth(day.getUTCMonth() + 1, 0)
  return written(day)
}

/** The month `n` months later, or earlier when negative. */
export function addMonths(month: Month, n: number): Month {
  const day = new Date(firstDayOf(month))
  day.setUTCMonth(day.getUTCMonth() + n)
  return monthOf(written(day))
}

/** The day `n` days later, or earlier when negative. */
export function addDays(date: CalendarDate, n: number): CalendarDate {
  const day = new Date(date)
  day.setUTCDate(day.getUTCDate() + n)
  return written(day)
}

/**
 * The same day one period later, brought back to the end of the month when it does
 * not exist there: the 31st of January, a month later, is the 28th of February.
 */
export function addPeriod(date: CalendarDate, unit: PeriodUnit, count: number): CalendarDate {
  if (unit === 'week') return addDays(date, 7 * count)
  const month = addMonths(monthOf(date), unit === 'month' ? count : 12 * count)
  const sameDay = `${month}-${date.slice(8)}` as CalendarDate
  const last = endOfMonth(month)
  return sameDay > last ? last : sameDay
}

/** How many days `to` is after `from`: 0 on the same day, negative when it is before. */
export function daysBetween(from: CalendarDate, to: CalendarDate): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS
}

export function weekday(date: CalendarDate): Weekday {
  return new Date(date).getUTCDay() as Weekday
}
