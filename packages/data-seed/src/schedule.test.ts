import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addDays } from './calendar.ts'
import { unevenPlan } from './schedule.ts'

// Two years, one of them leap, so every pair of month lengths is met.
test('the uneven plan falls on four days of the month, whatever the day the seed runs on', () => {
  for (let today = '2027-01-01'; today <= '2028-12-31'; today = addDays(today, 1)) {
    const days = unevenPlan(today).map((line) => line.dueOn.slice(8))
    assert.equal(new Set(days).size, 4, `run on ${today}`)
  }
})
