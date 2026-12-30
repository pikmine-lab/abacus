import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addDays, type CalendarDate } from '@abacus/kernel'
import { Refusal } from '@abacus/platform'
import { type CardSchedule, cycleOf, debitDateOf, isValidOn, monthStart } from './calendar.ts'
import { DAY_SHIFTS, type DayShift } from './vocabulary.ts'

const day = (raw: string) => raw as CalendarDate

function schedule(
  statementDay: number,
  statementShift: DayShift,
  debitDay: number,
  debitShift: DayShift,
): CardSchedule {
  return { statementDay, statementShift, debitDay, debitShift }
}

test('the debit day follows the cut-off that closes the purchase cycle', () => {
  const endOfMonth = schedule(25, 'none', 31, 'none')
  assert.equal(debitDateOf(endOfMonth, day('2026-09-10')), '2026-09-30')
  // Bought on the cut-off day, it still belongs to that cycle.
  assert.equal(debitDateOf(endOfMonth, day('2026-09-25')), '2026-09-30')
  assert.equal(debitDateOf(endOfMonth, day('2026-09-26')), '2026-10-31')
  // 31 reads "end of month" in a short month too.
  assert.equal(debitDateOf(schedule(31, 'none', 31, 'none'), day('2027-02-10')), '2027-02-28')
})

test('each scheduled day moves off a weekend its own way', () => {
  // October 31st, 2026 is a Saturday: a last-working-day debit comes on Friday.
  assert.equal(debitDateOf(schedule(25, 'none', 31, 'previous'), day('2026-09-26')), '2026-10-30')
  // Cut off at the end of the month, debited on the first working day of the next.
  const nextMonth = schedule(31, 'none', 1, 'next')
  assert.equal(debitDateOf(nextMonth, day('2026-09-30')), '2026-10-01')
  // November 1st, 2026 is a Sunday.
  assert.equal(debitDateOf(nextMonth, day('2026-10-15')), '2026-11-02')
  // June 20th, 2026 is a Saturday: the cut-off moves to Monday the 22nd, so a
  // purchase on the Sunday still closes with it.
  assert.equal(debitDateOf(schedule(20, 'next', 30, 'previous'), day('2026-06-21')), '2026-06-30')
  // May 31st, 2026 is a Sunday: the last working day before it is Friday the 29th.
  assert.equal(debitDateOf(schedule(25, 'none', 31, 'previous'), day('2026-05-10')), '2026-05-29')
  // June 21st, 2026 is a Sunday: the cycle closes on Friday the 19th, and a
  // purchase on the Saturday waits for the next one.
  const beforeSunday = schedule(21, 'previous', 30, 'none')
  assert.equal(debitDateOf(beforeSunday, day('2026-06-19')), '2026-06-30')
  assert.equal(debitDateOf(beforeSunday, day('2026-06-20')), '2026-07-30')
  // January 31st, 2026 is a Saturday: its cut-off lands on February 2nd, and
  // closes the cycle of a purchase made on February 1st.
  assert.equal(debitDateOf(schedule(31, 'next', 2, 'none'), day('2026-02-01')), '2026-02-02')
})

test('whatever the schedule, a cycle closes on or after the purchase and is debited on or after it closed', () => {
  const days = Array.from({ length: 31 }, (_, index) => index + 1)
  // Around the ends of a short month, where a weekend moves a day into another one.
  const bought = Array.from({ length: 9 }, (_, index) => addDays(day('2026-01-28'), index * 5))
  for (const statementDay of days)
    for (const statementShift of DAY_SHIFTS)
      for (const debitDay of days)
        for (const debitShift of DAY_SHIFTS)
          for (const purchasedOn of bought) {
            const { cutOffOn, dueOn } = cycleOf(
              { statementDay, statementShift, debitDay, debitShift },
              purchasedOn,
            )
            if (cutOffOn < purchasedOn || dueOn < cutOffOn)
              assert.fail(`${purchasedOn}, ${statementDay} ${statementShift}, ${debitDay} ${debitShift}`)
          }
})

test('a card works through the last day of its printed month', () => {
  const card = { expiryMonth: day('2028-02-01') }
  assert.equal(isValidOn(card, day('2028-02-29')), true)
  assert.equal(isValidOn(card, day('2028-03-01')), false)
})

test('bad_month: a month is kept as its first day, and anything else is refused', () => {
  assert.equal(monthStart('2026-09'), '2026-09-01')
  assert.equal(monthStart('2026-09-17'), '2026-09-01')
  for (const raw of ['', '2026', '2026-13', '2026-00', '2026-9', '09-2026', '2026-09-1', ' 2026-09'])
    assert.throws(
      () => monthStart(raw),
      (error) => error instanceof Refusal && error.code === 'bad_month',
      raw,
    )
})
