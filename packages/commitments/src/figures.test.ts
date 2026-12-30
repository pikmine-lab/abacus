import assert from 'node:assert/strict'
import { test } from 'node:test'
import { monthlyEquivalent } from './figures.ts'

test('what one period costs a month: a month is 1/n, a year 1/(12 n), a week 52/(12 n)', () => {
  assert.equal(monthlyEquivalent('13.49', 'EUR', 'month', 1), '13.49')
  assert.equal(monthlyEquivalent('100', 'EUR', 'month', 3), '33.33')
  assert.equal(monthlyEquivalent('240', 'EUR', 'year', 1), '20.00')
  assert.equal(monthlyEquivalent('240', 'EUR', 'year', 2), '10.00')
  assert.equal(monthlyEquivalent('10', 'EUR', 'week', 1), '43.33')
  assert.equal(monthlyEquivalent('10', 'EUR', 'week', 4), '10.83')
})

test('a cost is rounded once and exactly, the half away from zero', () => {
  // As floating-point numbers 0.29 / 2 falls just under 0.145.
  assert.equal(monthlyEquivalent('0.29', 'EUR', 'month', 2), '0.15')
  assert.equal(monthlyEquivalent('0.06', 'EUR', 'year', 1), '0.01')
  assert.equal(monthlyEquivalent('0.01', 'EUR', 'month', 120), '0.00')
})
