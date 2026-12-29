import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'

// An evening in UTC, where the instance lives, is already the next day in Paris.
// Set before the calendar loads: it reads its day once, as it does.
process.env.DEFAULT_TIME_ZONE = 'UTC'
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T22:30:00Z') })
const { HISTORY_START, TODAY } = await import('./calendar.ts')

after(() => mock.timers.reset())

test('the demo ends on the day it is where the demo person lives, not on the one of the instance', () => {
  assert.equal(TODAY, '2026-06-16')
  assert.equal(HISTORY_START, '2025-06-16')
})
