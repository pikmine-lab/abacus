import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveSort } from '@abacus/platform/sort'
import { ACCOUNT_SORTS, DEFAULT_ACCOUNT_SORT, sortAccounts } from './vocabulary.ts'

const account = (name: string, balance: string, lastCheckedOn: string | null) => ({
  account: { name, balance },
  lastCheckedOn,
})

test('accounts rank on their last check, the never checked one first', () => {
  const accounts = [account('Checked', '0.00', '2026-03-31'), account('Never', '0.00', null)]
  assert.deepEqual(
    sortAccounts(accounts, { field: 'checked', direction: 'asc' }).map((s) => s.account.name),
    ['Never', 'Checked'],
  )
  assert.deepEqual(
    sortAccounts(accounts, { field: 'checked', direction: 'desc' }).map((s) => s.account.name),
    ['Checked', 'Never'],
  )
})

test('accounts rank on their name by default, and on their balance as a number', () => {
  const accounts = [
    account('Livret', '900.00', null),
    account('courant', '1000.00', null),
    account('Épargne', '-5.00', null),
  ]
  assert.deepEqual(
    sortAccounts(accounts).map((s) => s.account.name),
    ['courant', 'Épargne', 'Livret'],
  )
  assert.deepEqual(
    sortAccounts(accounts, { field: 'balance', direction: 'desc' }).map((s) => s.account.name),
    ['courant', 'Livret', 'Épargne'],
  )
})

test('a criterion no list offers falls back to its default order', () => {
  assert.deepEqual(resolveSort(ACCOUNT_SORTS, DEFAULT_ACCOUNT_SORT, 'balance', 'sideways'), {
    field: 'balance',
    // A direction that says nothing leaves the criterion's own default in place.
    direction: 'desc',
  })
  assert.deepEqual(resolveSort(ACCOUNT_SORTS, DEFAULT_ACCOUNT_SORT, 'amount', 'asc'), DEFAULT_ACCOUNT_SORT)
})
