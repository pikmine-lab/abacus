import assert from 'node:assert/strict'
import test from 'node:test'
import { railMarks } from './rail-marks.ts'

const TODAY = '2026-12-30'

type Line = Parameters<typeof railMarks>[0]
const every = (nextDueOn: string, periodUnit: Line['periodUnit'], periodCount = 1): Line => ({
  nextDueOn: nextDueOn as Line['nextDueOn'],
  periodUnit,
  periodCount,
})
/** What a plan is read without: its own lines say its dates. */
const monthly = every('2027-01-10', 'month')

const plan = (...lines: [dueOn: string, paid?: 'paid'][]) =>
  lines.map(([dueOn, paid], i) => ({ id: String(i), dueOn, amount: '10.00', paid: paid === 'paid' }))
const days = (...args: Parameters<typeof railMarks>) => railMarks(...args).map((mark) => mark.dueOn)

test('a commitment steps from its next date by its own rhythm, as far as thirty days', () => {
  assert.deepEqual(days(monthly, undefined, TODAY), ['2027-01-10'])
  // Thirty days ahead is still on the rail; the day after is past it.
  assert.deepEqual(days(every('2027-01-01', 'week', 2), undefined, TODAY), [
    '2027-01-01',
    '2027-01-15',
    '2027-01-29',
  ])
  assert.deepEqual(days(every('2027-01-02', 'week', 2), undefined, TODAY), ['2027-01-02', '2027-01-16'])
  assert.deepEqual(days(every('2027-01-29', 'month'), undefined, TODAY), ['2027-01-29'])
  assert.deepEqual(days(every('2026-12-29', 'month'), undefined, TODAY), ['2026-12-29', '2027-01-29'])
})

test('the first date past the window shows only when nothing ahead falls inside', () => {
  assert.deepEqual(days(every('2027-01-30', 'month'), undefined, TODAY), ['2027-01-30'])
  assert.deepEqual(days(every('2026-12-30', 'year'), undefined, TODAY), ['2026-12-30', '2027-12-30'])
})

test('a plan is read line by line, those paid left out', () => {
  assert.deepEqual(
    days(monthly, plan(['2026-11-10', 'paid'], ['2026-12-10'], ['2027-01-05'], ['2027-03-10']), TODAY),
    ['2026-12-10', '2027-01-05'],
  )
  assert.deepEqual(days(monthly, plan(['2026-12-10'], ['2027-03-10'], ['2027-04-10']), TODAY), [
    '2026-12-10',
    '2027-03-10',
  ])
  assert.deepEqual(days(monthly, plan(['2026-12-10', 'paid']), TODAY), [])
})

test('a plan written out of order draws its oldest line first, and the nearest past the window', () => {
  assert.deepEqual(days(monthly, plan(['2027-01-12'], ['2026-12-22'], ['2027-02-02']), TODAY), [
    '2026-12-22',
    '2027-01-12',
  ])
  assert.deepEqual(days(monthly, plan(['2027-04-02'], ['2027-02-02'], ['2027-03-12']), TODAY), ['2027-02-02'])
})
