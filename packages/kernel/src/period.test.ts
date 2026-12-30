import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addDays,
  addMonths,
  addPeriod,
  type CalendarDate,
  daysBetween,
  endOfMonth,
  firstDayOf,
  type Month,
  monthOf,
  parseCalendarDate,
  weekday,
} from './index.ts'

function day(raw: string): CalendarDate {
  const parsed = parseCalendarDate(raw)
  assert.ok(parsed, raw)
  return parsed
}

const month = (raw: string) => monthOf(day(`${raw}-01`))

test('a day belongs to its month, which opens on the 1st', () => {
  assert.equal(monthOf(day('2026-12-29')), '2026-12')
  assert.equal(firstDayOf(month('2026-12')), '2026-12-01')
})

test('a month ends on its own last day, leap years included', () => {
  for (const [of, last] of [
    ['2026-01', '2026-01-31'],
    ['2026-04', '2026-04-30'],
    ['2026-12', '2026-12-31'],
    ['2027-02', '2027-02-28'],
    ['2028-02', '2028-02-29'],
    // A century is a leap year only when 400 divides it.
    ['2100-02', '2100-02-28'],
    ['2000-02', '2000-02-29'],
  ] as const)
    assert.equal(endOfMonth(month(of)), last)
})

test('months are counted across years, both ways', () => {
  for (const [from, n, to] of [
    ['2026-09', 1, '2026-10'],
    ['2026-12', 1, '2027-01'],
    ['2026-01', -1, '2025-12'],
    ['2026-03', -15, '2024-12'],
    ['2026-03', 24, '2028-03'],
    ['2026-03', 0, '2026-03'],
  ] as const)
    assert.equal(addMonths(month(from), n), to, `${from} ${n}`)
})

test('days are counted across months, leap days and years, both ways', () => {
  for (const [from, n, to] of [
    ['2026-09-30', 1, '2026-10-01'],
    ['2026-12-31', 1, '2027-01-01'],
    ['2027-01-01', -1, '2026-12-31'],
    ['2028-02-28', 1, '2028-02-29'],
    ['2027-02-28', 1, '2027-03-01'],
    ['2028-03-01', -1, '2028-02-29'],
    ['2026-03-05', 7, '2026-03-12'],
    ['2026-03-05', 365, '2027-03-05'],
    ['2026-03-05', 0, '2026-03-05'],
  ] as const)
    assert.equal(addDays(day(from), n), to, `${from} ${n}`)
})

test('adds periods with end-of-month clamping', () => {
  assert.equal(addPeriod(day('2026-01-31'), 'month', 1), '2026-02-28')
  assert.equal(addPeriod(day('2026-01-15'), 'month', 1), '2026-02-15')
  assert.equal(addPeriod(day('2026-11-30'), 'month', 3), '2027-02-28')
  assert.equal(addPeriod(day('2026-01-01'), 'week', 2), '2026-01-15')
  assert.equal(addPeriod(day('2026-03-10'), 'year', 1), '2027-03-10')
})

test('a clamped day stays where it fell: the next period counts from it', () => {
  const february = addPeriod(day('2027-01-31'), 'month', 1)
  assert.equal(february, '2027-02-28')
  assert.equal(addPeriod(february, 'month', 1), '2027-03-28')
})

test('a period reaches into leap years and crosses new years, both ways', () => {
  for (const [from, unit, count, to] of [
    ['2028-02-29', 'year', 1, '2029-02-28'],
    ['2028-02-29', 'year', 4, '2032-02-29'],
    ['2028-01-31', 'month', 1, '2028-02-29'],
    ['2026-12-31', 'month', 1, '2027-01-31'],
    ['2026-12-28', 'week', 1, '2027-01-04'],
    ['2026-03-31', 'month', -1, '2026-02-28'],
    ['2026-03-31', 'month', 0, '2026-03-31'],
    ['0004-01-31', 'month', 1, '0004-02-29'],
  ] as const)
    assert.equal(addPeriod(day(from), unit, count), to, `${from} ${count} ${unit}`)
})

test('the days between two dates are whole, negative backwards, and ignore clock changes', () => {
  assert.equal(daysBetween(day('2026-10-24'), day('2026-10-26')), 2)
  assert.equal(daysBetween(day('2026-03-28'), day('2026-03-30')), 2)
  assert.equal(daysBetween(day('2026-12-29'), day('2026-12-29')), 0)
  assert.equal(daysBetween(day('2026-10-05'), day('2026-10-02')), -3)
  assert.equal(daysBetween(day('2028-01-01'), day('2029-01-01')), 366)
})

test('a weekday runs from 0 for Sunday to 6 for Saturday', () => {
  assert.deepEqual(
    ['2026-10-31', '2026-11-01', '2026-11-02'].map((raw) => weekday(day(raw))),
    [6, 0, 1],
  )
})

test('the first years of the calendar are not those of the 1900s', () => {
  assert.equal(addDays(day('0099-12-31'), 1), '0100-01-01')
  assert.equal(endOfMonth(month('0004-02')), '0004-02-29')
})

test('a day past the four-digit years is refused, not written another way', () => {
  assert.equal(endOfMonth(month('9999-12')), '9999-12-31')
  assert.throws(() => addDays(day('9999-12-31'), 1), RangeError)
  assert.throws(() => addMonths(month('9999-12'), 1), RangeError)
  assert.throws(() => addDays(day('0000-01-01'), -1), RangeError)
  for (const unit of ['week', 'month', 'year'] as const)
    assert.throws(() => addPeriod(day('9999-12-31'), unit, 1), RangeError, unit)
})

test('a browser without Temporal counts the same', () => {
  const start = day('2028-02-29')
  const held = globalThis.Temporal
  Reflect.deleteProperty(globalThis, 'Temporal')
  try {
    assert.equal(addDays(start, 1), '2028-03-01')
    assert.equal(endOfMonth(addMonths(monthOf(start), 12)), '2029-02-28')
    assert.equal(daysBetween(start, addDays(start, 30)), 30)
    assert.equal(weekday(start), 2)
  } finally {
    globalThis.Temporal = held
  }
})

// Checked by the compiler, never run: a day, a month and a text do not stand for each other.
void ((date: CalendarDate, of: Month) => [
  // @ts-expect-error a day is not a month
  endOfMonth(date),
  // @ts-expect-error a month is not a day
  addDays(of, 1),
  // @ts-expect-error a text is not a day until parsed
  addDays('2026-12-29', 1),
  // @ts-expect-error Sunday is 0, never 7
  weekday(date) === 7,
])
