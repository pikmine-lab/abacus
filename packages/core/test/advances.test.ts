import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claimState } from '../src/domain/advance.ts'

test('the claim state of an expense reads across its shares', () => {
  const share = (amount: string, refunded: string, closed = false) => ({ amount, refunded, closed })
  assert.equal(claimState({ shares: [] }), null)
  assert.equal(claimState({ shares: [share('30', '30'), share('30', '0')] }), 'open')
  assert.equal(claimState({ shares: [share('30', '30'), share('30', '10', true)] }), 'written_off')
  assert.equal(claimState({ shares: [share('30', '30'), share('30', '30', true)] }), 'settled')
})
