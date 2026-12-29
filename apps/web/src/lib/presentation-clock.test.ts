import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasExpired } from './presentation-clock.ts'

test('a deadline has expired once its second is reached', () => {
  const now = Date.now() / 1000
  assert.equal(hasExpired(now + 60), false)
  assert.equal(hasExpired(now - 60), true)
})

test('a deadline that is missing or unreadable has expired', () => {
  assert.equal(hasExpired(Number(null)), true)
  assert.equal(hasExpired(Number('soon')), true)
})
