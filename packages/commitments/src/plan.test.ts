import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { defaultSchedule, scheduleTotals } from './plan.ts'

const day = (text: string) => text as CalendarDate
const linesOf = (input: Parameters<typeof defaultSchedule>[0]) =>
  defaultSchedule(input).map(({ dueOn, amount }) => [dueOn, amount])

test('the default schedule spreads the rounding onto the last installment', () => {
  // 1000 in 3 is not divisible: the plan must still add up to 1000 exactly.
  assert.deepEqual(linesOf({ totalAmount: '1000', installmentsTotal: 3, firstDueOn: day('2026-03-10') }), [
    ['2026-03-10', '333.33'],
    ['2026-04-10', '333.33'],
    ['2026-05-10', '333.34'],
  ])
})

test('installments fall one period apart, whatever the period', () => {
  const plan = { totalAmount: '30', installmentsTotal: 3, firstDueOn: day('2026-01-31') }
  const daysOf = (rhythm: Partial<Parameters<typeof defaultSchedule>[0]>) =>
    defaultSchedule({ ...plan, ...rhythm }).map(({ dueOn }) => dueOn)
  assert.deepEqual(daysOf({ periodUnit: 'week', periodCount: 2 }), ['2026-01-31', '2026-02-14', '2026-02-28'])
  assert.deepEqual(daysOf({ periodUnit: 'year' }), ['2026-01-31', '2027-01-31', '2028-01-31'])
  // Each day is counted from the one before: once a short month brought it back, it stays there.
  assert.deepEqual(daysOf({}), ['2026-01-31', '2026-02-28', '2026-03-28'])
})

test('a total is taken to the cent before it is split', () => {
  assert.deepEqual(linesOf({ totalAmount: '10.005', installmentsTotal: 2, firstDueOn: day('2026-03-10') }), [
    ['2026-03-10', '5.00'],
    ['2026-04-10', '5.01'],
  ])
})

test('no day is looked for after the last installment', () => {
  assert.deepEqual(linesOf({ totalAmount: '5', installmentsTotal: 1, firstDueOn: day('9999-12-31') }), [
    ['9999-12-31', '5.00'],
  ])
})

test('a schedule being typed adds up exactly, and says what is left to pay', () => {
  assert.deepEqual(
    scheduleTotals(
      [
        { amount: '0.10', paid: true },
        { amount: '0.20', paid: false },
        { amount: '1000000.03', paid: false },
      ],
      'EUR',
    ),
    { total: '1000000.33', remaining: '1000000.23' },
  )
  assert.deepEqual(scheduleTotals([], 'EUR'), { total: '0.00', remaining: '0.00' })
})

test('a line that cannot be read counts for nothing, and the others still add up', () => {
  const unreadable = ['', ' ', '-', '12,5', 'abc', 'Infinity', '1e400']
  assert.deepEqual(
    scheduleTotals(
      [...unreadable, '12.5'].map((amount) => ({ amount, paid: false })),
      'EUR',
    ),
    { total: '12.50', remaining: '12.50' },
  )
})

test('each line counts to the cent, as it is stored, whatever the currency writes', () => {
  const lines = ['1.005', '1.005'].map((amount) => ({ amount, paid: false }))
  assert.equal(scheduleTotals(lines, 'USD').total, '2.02')
  assert.equal(scheduleTotals([{ amount: '1500', paid: false }], 'JPY').total, '1500')
  assert.equal(scheduleTotals([{ amount: '1500.5', paid: false }], 'jpy').total, '1500.5')
})
