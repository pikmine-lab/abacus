import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveSort } from '@abacus/platform/sort'
import { CATEGORY_SORTS, DEFAULT_CATEGORY_SORT, sortCategories } from './vocabulary.ts'

const categories = [
  { name: 'Rent', groupLabel: 'Home' },
  { name: 'Loose', groupLabel: null },
  { name: 'Bread', groupLabel: 'Food' },
]

test('categories read grouped, and what has no group closes the list', () => {
  assert.deepEqual(
    sortCategories(categories, DEFAULT_CATEGORY_SORT).map((c) => c.name),
    ['Bread', 'Rent', 'Loose'],
  )
  assert.deepEqual(
    sortCategories(categories, { field: 'name', direction: 'asc' }).map((c) => c.name),
    ['Bread', 'Loose', 'Rent'],
  )
})

test('a group reads in the order of its names, whichever way the groups run', () => {
  const food = { name: 'Apples', groupLabel: 'Food' }
  for (const [direction, expected] of [
    ['asc', ['Apples', 'Bread', 'Rent', 'Loose']],
    ['desc', ['Rent', 'Apples', 'Bread', 'Loose']],
  ] as const)
    assert.deepEqual(
      sortCategories([...categories, food], { field: 'group', direction }).map((c) => c.name),
      expected,
    )
})

test('a criterion the list of categories does not offer falls back to its default order', () => {
  assert.deepEqual(resolveSort(CATEGORY_SORTS, DEFAULT_CATEGORY_SORT, 'name', 'desc'), {
    field: 'name',
    direction: 'desc',
  })
  assert.deepEqual(
    resolveSort(CATEGORY_SORTS, DEFAULT_CATEGORY_SORT, 'balance', 'desc'),
    DEFAULT_CATEGORY_SORT,
  )
})
