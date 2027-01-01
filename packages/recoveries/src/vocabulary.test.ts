import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { claimState, percentOfShare, shareFromPercent, shareProgress, shareState } from './vocabulary.ts'

const day = (text: string) => text as CalendarDate
const share = (amount: string, refunded: string, closed = false) => ({ amount, refunded, closed })

test('a share is settled once it is all back, even closed, and written off when closed short of it', () => {
  assert.equal(shareState(share('30.00', '0.00')), 'open')
  assert.equal(shareState(share('30.00', '29.99')), 'open')
  assert.equal(shareState(share('30.00', '30.00')), 'settled')
  assert.equal(shareState(share('30.00', '30.00', true)), 'settled')
  assert.equal(shareState(share('30.00', '10.00', true)), 'written_off')
  // As texts, 100 comes before 30.
  assert.equal(shareState(share('30.00', '100.00')), 'settled')
})

test('an expense is open while anyone owes, written off when someone stopped short, settled otherwise', () => {
  const [open, settled, writtenOff] = [share('30', '0'), share('30', '30'), share('30', '10', true)]
  assert.equal(claimState([]), null)
  assert.equal(claimState([settled, writtenOff, open]), 'open')
  assert.equal(claimState([settled, writtenOff]), 'written_off')
  assert.equal(claimState([settled, settled]), 'settled')
})

const PLAN = [
  { dueOn: day('2026-08-01'), amount: '20.00' },
  { dueOn: day('2026-09-01'), amount: '20.00' },
  { dueOn: day('2026-10-01'), amount: '20.00' },
]

test('a plan is read against what came back in total: the next line, what is left of it, what is late', () => {
  const on = (today: string, refunded: string) => shareProgress(share('60.00', refunded), PLAN, day(today))
  assert.deepEqual(on('2026-07-31', '0.00'), {
    nextDue: { dueOn: '2026-08-01', amount: '20.00' },
    late: '0.00',
  })
  // Due today is already expected.
  assert.deepEqual(on('2026-08-01', '0.00'), {
    nextDue: { dueOn: '2026-08-01', amount: '20.00' },
    late: '20.00',
  })
  // The first line is covered to the cent: the second one is next, whole.
  assert.deepEqual(on('2026-08-20', '20.00'), {
    nextDue: { dueOn: '2026-09-01', amount: '20.00' },
    late: '0.00',
  })
  assert.deepEqual(on('2026-08-20', '25.00'), {
    nextDue: { dueOn: '2026-09-01', amount: '15.00' },
    late: '0.00',
  })
  assert.deepEqual(on('2026-10-15', '25.10'), {
    nextDue: { dueOn: '2026-09-01', amount: '14.90' },
    late: '34.90',
  })
})

test('nothing is next nor late without a plan, once all is back, or once written off', () => {
  const nothing = { nextDue: null, late: '0.00' }
  const today = day('2027-01-01')
  assert.deepEqual(shareProgress(share('60.00', '0.00'), [], today), nothing)
  assert.deepEqual(shareProgress(share('60.00', '60.00'), PLAN, today), nothing)
  assert.deepEqual(shareProgress(share('60.00', '10.00', true), PLAN, today), nothing)
})

test('a percentage of an amount is a share to the cent, rounded once and exactly', () => {
  assert.equal(shareFromPercent('90', 100), '90.00')
  assert.equal(shareFromPercent('100', 33.3), '33.30')
  assert.equal(shareFromPercent('0.05', 50), '0.03')
  // As floating-point numbers, 1.15 × 50 falls just under 57.5.
  assert.equal(shareFromPercent('1.15', 50), '0.58')
  assert.equal(shareFromPercent('90', 0), '0.00')
})

test('a share is a percentage of the amount', () => {
  assert.equal(percentOfShare('100', '29'), 29)
  assert.equal(percentOfShare('60.00', '15.00'), 25)
  assert.equal(percentOfShare('90', '30')?.toFixed(1), '33.3')
})

test('there is no share while what is typed is no number, nor of an amount that is not above zero', () => {
  for (const total of ['', ' ', 'abc', '0', '-10', 'Infinity', '1e30']) {
    assert.equal(shareFromPercent(total, 50), null, `of "${total}"`)
    assert.equal(percentOfShare(total, '10'), null, `of "${total}"`)
  }
  for (const percent of [Number.NaN, Number.POSITIVE_INFINITY])
    assert.equal(shareFromPercent('90', percent), null)
  for (const typed of ['', 'abc', 'Infinity']) assert.equal(percentOfShare('90', typed), null)
})
