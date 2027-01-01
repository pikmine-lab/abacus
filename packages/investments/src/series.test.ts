import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addDays, type CalendarDate } from '@abacus/kernel'
import type { Trade } from './cost.ts'
import { type Closes, historyOf, type ValuationDay, worthByDay } from './series.ts'

const day = (text: string) => text as CalendarDate
const window = (from: string, to: string) => ({ from: day(from), to: day(to) })

function trade(
  type: Trade['type'],
  quantity: string,
  operatedOn: string,
  assetId = 'asset',
  accountId = 'account',
): Trade {
  const recordedAt = '2026-01-01T00:00:00.000000Z'
  return {
    id: 'id',
    accountId,
    assetId,
    type,
    quantity,
    amount: '1',
    operatedOn: day(operatedOn),
    recordedAt,
  }
}

const closes = (prices: Record<string, string>): Closes => ({
  days: Object.keys(prices).map(day),
  prices: Object.values(prices),
})
const only = (prices: Record<string, string>) => new Map([['asset', closes(prices)]])

test('each day is worth what is held that day at the last close known by then', () => {
  const trades = [
    // In no order: only their days count.
    trade('sell', '4', '2026-01-09'),
    trade('buy', '10', '2026-01-06'),
  ]
  const known = only({ '2026-01-05': '100', '2026-01-07': '110.5', '2026-01-10': '90' })
  assert.deepEqual(worthByDay(trades, known, window('2026-01-05', '2026-01-11')), [
    '0.00',
    '1000.00',
    '1105.00',
    // A day without a close keeps the last one.
    '1105.00',
    '663.00',
    '540.00',
    '540.00',
  ])
})

test('a window may end on the last day of the calendar', () => {
  const trades = [trade('buy', '2', '9999-12-30')]
  const known = only({ '2026-01-05': '10' })
  assert.deepEqual(worthByDay(trades, known, window('9999-12-29', '9999-12-31')), ['0.00', '20.00', '20.00'])
  assert.deepEqual(worthByDay(trades, known, window('9999-12-31', '9999-12-31')), ['20.00'])
  // A window that ends before it starts has no day.
  assert.deepEqual(worthByDay(trades, known, window('9999-12-31', '9999-12-30')), [])
})

test('what happened before the window counts from its first day', () => {
  const trades = [trade('buy', '10', '2020-01-06'), trade('sell', '9', '2025-12-31')]
  const known = only({ '2020-01-06': '1', '2025-12-30': '7', '2026-01-02': '8' })
  assert.deepEqual(worthByDay(trades, known, window('2026-01-01', '2026-01-02')), ['7.00', '8.00'])
})

test('before the first close, the oldest one is carried backwards, even from after the window', () => {
  const trades = [trade('buy', '2', '2026-01-01')]
  assert.deepEqual(
    worthByDay(trades, only({ '2026-01-03': '50', '2026-01-04': '60' }), window('2026-01-01', '2026-01-04')),
    ['100.00', '100.00', '100.00', '120.00'],
  )
  assert.deepEqual(
    worthByDay(trades, only({ '2027-01-01': '50', '2027-01-02': '60' }), window('2026-01-01', '2026-01-02')),
    ['100.00', '100.00'],
  )
})

test('without a close an asset counts for nothing, and the others still count', () => {
  const trades = [
    trade('buy', '2', '2026-01-01'),
    trade('buy', '5', '2026-01-01', 'unpriced'),
    trade('buy', '5', '2026-01-01', 'empty'),
  ]
  const known = new Map([
    ['asset', closes({ '2026-01-01': '10' })],
    ['empty', closes({})],
  ])
  assert.deepEqual(worthByDay(trades, known, window('2026-01-01', '2026-01-01')), ['20.00'])
})

test('a quantity below zero does not count, until it is back above', () => {
  const trades = [
    trade('sell', '3', '2026-01-01'),
    trade('buy', '3', '2026-01-02'),
    trade('buy', '1', '2026-01-03'),
    trade('buy', '1', '2026-01-01', 'other'),
  ]
  const known = new Map([
    ['asset', closes({ '2026-01-01': '10' })],
    ['other', closes({ '2026-01-01': '1' })],
  ])
  assert.deepEqual(worthByDay(trades, known, window('2026-01-01', '2026-01-03')), ['1.00', '1.00', '11.00'])
})

test('an asset is counted whole, over every account that holds it', () => {
  // 3 on one account, 1 short on the other: 2.
  const trades = [
    trade('buy', '3', '2026-01-01', 'asset', 'one'),
    trade('sell', '1', '2026-01-01', 'asset', 'two'),
  ]
  assert.deepEqual(worthByDay(trades, only({ '2026-01-01': '10' }), window('2026-01-01', '2026-01-01')), [
    '20.00',
  ])
})

test('a day is rounded once, when everything is added up', () => {
  // 0.004 + 0.004 = 0.008. Rounded one by one, it would be nothing.
  const trades = [trade('buy', '1', '2026-01-01'), trade('buy', '1', '2026-01-01', 'other')]
  const known = new Map([
    ['asset', closes({ '2026-01-01': '0.004' })],
    ['other', closes({ '2026-01-01': '0.004' })],
  ])
  assert.deepEqual(worthByDay(trades, known, window('2026-01-01', '2026-01-01')), ['0.01'])
})

test('a window that ends before it starts has no day, and one where nothing is held is worth nothing', () => {
  assert.deepEqual(worthByDay([], new Map(), window('2026-01-02', '2026-01-01')), [])
  assert.deepEqual(worthByDay([], new Map(), window('2026-02-28', '2026-03-01')), ['0.00', '0.00'])
})

/** Days in a row from the 1st of January 2026, each with what it had made by then. */
const daysOf = (performances: readonly string[]): ValuationDay[] =>
  performances.map((performance, n) => ({
    day: addDays(day('2026-01-01'), n),
    value: '1.00',
    holdings: '1.00',
    contributions: '1.00',
    performance,
  }))
const flat = (length: number) => daysOf(Array.from({ length }, () => '0.00'))

test('a history goes by day up to 45 days, and by month beyond', () => {
  const short = flat(45)
  const daily = historyOf(short)
  assert.equal(daily.step, 'day')
  assert.deepEqual(daily.milestones, short)
  assert.deepEqual([daily.from, daily.to], ['2026-01-01', '2026-02-14'])

  // 61 days: to the 2nd of March.
  const monthly = historyOf(flat(61))
  assert.equal(historyOf(flat(46)).step, 'month')
  assert.equal(monthly.step, 'month')
  // The last day of each month, and the last one there is.
  assert.deepEqual(
    monthly.milestones.map((milestone) => milestone.day),
    ['2026-01-31', '2026-02-28', '2026-03-02'],
  )
  assert.deepEqual([monthly.start.day, monthly.end.day], ['2026-01-01', '2026-03-02'])
})

test('a month that comes back a year later is another month', () => {
  const [first, second] = [flat(31), flat(31).map((d) => ({ ...d, day: addDays(d.day, 365) }))]
  assert.deepEqual(
    historyOf([...first, ...second]).milestones.map((milestone) => milestone.day),
    ['2026-01-31', '2027-01-31'],
  )
})

test('the high and the low are amounts read on every day, the first one reached kept', () => {
  // As texts, 9 comes after 100 and -5 after -20.
  const history = historyOf(daysOf(['0.00', '9.00', '100.00', '100.00', '-5.00', '-20.00', '-20.00', '3.00']))
  assert.deepEqual([history.high.day, history.high.performance], ['2026-01-03', '100.00'])
  assert.deepEqual([history.low.day, history.low.performance], ['2026-01-06', '-20.00'])

  // A peak between two ends of month is still a peak.
  const peak = flat(61)
  peak[10] = { ...peak[10]!, performance: '50.00' }
  assert.equal(historyOf(peak).high.day, '2026-01-11')
})

test('a history of no day is refused', () => {
  assert.throws(() => historyOf([]), RangeError)
})
