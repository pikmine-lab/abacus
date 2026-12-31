import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inTurn } from './attribution.ts'

test('money goes to the installments in the order they were paid, whatever the contract says', () => {
  const paid = [
    { movementId: 'march', position: 1, rank: 1 },
    { movementId: 'january', position: 2, rank: 0 },
    { movementId: 'april', position: 3, rank: 2 },
  ]
  assert.deepEqual(
    inTurn(paid).map(({ movementId }) => movementId),
    ['january', 'march', 'april'],
  )
  assert.equal(paid[0]!.movementId, 'march', 'the list given is left as it was')
})
