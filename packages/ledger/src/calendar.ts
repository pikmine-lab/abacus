/**
 * The days a card gives to what it pays. Nothing here reaches the database, so
 * a form can show the debit a schedule gives before anything is recorded.
 */
import {
  addDays,
  addMonths,
  type CalendarDate,
  endOfMonth,
  firstDayOf,
  type Month,
  monthOf,
  weekday,
} from '@abacus/kernel'
// By its own path: a component of the browser loads this file, and the main
// entry of the platform would bring it the database driver.
import { Refusal } from '@abacus/platform/refusals'
import type { DayShift } from './vocabulary.ts'

/** When a deferred card closes a cycle and when its total is debited: days of the month, 31 reading "its last day". */
export interface CardSchedule {
  statementDay: number
  statementShift: DayShift
  debitDay: number
  debitShift: DayShift
}

/** One cycle of a deferred card: the day that closes it, and the debit its schedule expects. */
export interface Cycle {
  cutOffOn: CalendarDate
  dueOn: CalendarDate
}

/** How far a day moves off a weekend, the days the interbank payment systems are closed. */
const OFF_SATURDAY: Readonly<Record<DayShift, number>> = { none: 0, previous: -1, next: 2 }
const OFF_SUNDAY: Readonly<Record<DayShift, number>> = { none: 0, previous: -2, next: 1 }

/** A day of a month, clamped to its last one, then moved off a weekend when the card says so. */
function scheduledDay(month: Month, day: number, shift: DayShift): CalendarDate {
  const last = endOfMonth(month)
  const wanted = addDays(firstDayOf(month), day - 1)
  const on = wanted < last ? wanted : last
  const fallsOn = weekday(on)
  if (fallsOn === 6) return addDays(on, OFF_SATURDAY[shift])
  return fallsOn === 0 ? addDays(on, OFF_SUNDAY[shift]) : on
}

/**
 * The first occurrence of a monthly day that falls on or after a date. The
 * scan starts a month early because a weekend shift can carry a month's day
 * into the next one (the 31st moved to Monday the 2nd). Shifted days never
 * move by more than two days, so the occurrences stay in order and the first
 * one reached is the one.
 */
function firstOnOrAfter(date: CalendarDate, day: number, shift: DayShift): CalendarDate {
  for (let month = addMonths(monthOf(date), -1); ; month = addMonths(month, 1)) {
    const candidate = scheduledDay(month, day, shift)
    if (candidate >= date) return candidate
  }
}

/**
 * The cycle a purchase on a deferred card belongs to: the cut-off that closes
 * it, the first one on or after the purchase day, since a purchase made on the
 * cut-off day still belongs to that cycle; and the debit the schedule expects,
 * the first debit day on or after that cut-off. A card cut off on the 25th and
 * debited on the last day of the month expects a purchase of September 26th to
 * be debited on October 31st; one cut off at the end of the month and debited
 * on the 1st expects a purchase of September 30th on October 1st.
 */
export function cycleOf(schedule: CardSchedule, purchasedOn: CalendarDate): Cycle {
  const cutOffOn = firstOnOrAfter(purchasedOn, schedule.statementDay, schedule.statementShift)
  return { cutOffOn, dueOn: firstOnOrAfter(cutOffOn, schedule.debitDay, schedule.debitShift) }
}

/** The debit a deferred card's schedule expects for a purchase. */
export function debitDateOf(schedule: CardSchedule, purchasedOn: CalendarDate): CalendarDate {
  return cycleOf(schedule, purchasedOn).dueOn
}

/** Whether a card still works on a day: through the last day of its printed month. */
export function isValidOn(card: { expiryMonth: CalendarDate }, on: CalendarDate): boolean {
  return on <= endOfMonth(monthOf(card.expiryMonth))
}

const MONTH_OR_DAY = /^(\d{4}-(?:0[1-9]|1[0-2]))(?:-\d{2})?$/

/**
 * A month as its column holds it: its first day, nothing finer. "YYYY-MM" is
 * how it is said, and a whole day is taken for its month, whatever its number.
 * Refuses with `bad_month`.
 */
export function monthStart(value: string): CalendarDate {
  const month = MONTH_OR_DAY.exec(value)?.[1]
  if (!month) throw new Refusal('bad_month', `"${value}" is not a month: write it as YYYY-MM`)
  return firstDayOf(month as Month)
}
