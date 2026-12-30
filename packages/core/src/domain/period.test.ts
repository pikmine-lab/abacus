import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addPeriod } from './period.ts'

test('adds periods with end-of-month clamping', () => {
  assert.equal(addPeriod('2026-01-31', 'month', 1), '2026-02-28')
  assert.equal(addPeriod('2026-01-15', 'month', 1), '2026-02-15')
  assert.equal(addPeriod('2026-11-30', 'month', 3), '2027-02-28')
  assert.equal(addPeriod('2026-01-01', 'week', 2), '2026-01-15')
  assert.equal(addPeriod('2026-03-10', 'year', 1), '2027-03-10')
})
