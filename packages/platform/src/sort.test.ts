import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareKeys, resolveSort, type SortChoice, type SortFields, sortBy } from './sort.ts'

const FIELDS: SortFields<'name' | 'amount'> = { name: 'asc', amount: 'desc' }
const FALLBACK: SortChoice<'name' | 'amount'> = { field: 'name', direction: 'asc' }

test('a criterion alone runs its own way, and a direction overrides it', () => {
  assert.deepEqual(resolveSort(FIELDS, FALLBACK, 'amount'), { field: 'amount', direction: 'desc' })
  assert.deepEqual(resolveSort(FIELDS, FALLBACK, 'amount', 'asc'), { field: 'amount', direction: 'asc' })
  assert.deepEqual(resolveSort(FIELDS, FALLBACK, 'amount', 'up'), { field: 'amount', direction: 'desc' })
})

test('a criterion the list does not offer falls back to its default order', () => {
  for (const field of [undefined, null, '', 'date'])
    assert.deepEqual(resolveSort(FIELDS, FALLBACK, field, 'desc'), FALLBACK)
})

test('names compare without case or accent, and the numbers inside them by value', () => {
  assert.equal(compareKeys('Écart', 'ecart'), 0)
  assert.ok(compareKeys('Lot 9', 'Lot 10') < 0)
  assert.ok(compareKeys(9, 10) < 0)
})

test('what is unknown comes last whichever way the list runs, and the list given is left as it is', () => {
  const items = [null, 2, 3, null, 1]
  assert.deepEqual(
    sortBy(items, (item) => item, 'asc'),
    [1, 2, 3, null, null],
  )
  assert.deepEqual(
    sortBy(items, (item) => item, 'desc'),
    [3, 2, 1, null, null],
  )
  assert.deepEqual(items, [null, 2, 3, null, 1])
})
