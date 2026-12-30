import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { resolveSort } from '../src/domain/sort.ts'
import {
  declareAsset,
  listOperations,
  positions,
  recordOperations,
  setManualPrice,
} from '../src/services/investments.ts'
import { DEFAULT_MOVEMENT_SORT, MOVEMENT_SORTS } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

test('an unranked value stays last whichever way the list runs', async () => {
  const user = await seedUser()
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  const priced = await declareAsset(user, { name: 'Priced', nature: 'other' })
  const unpriced = await declareAsset(user, { name: 'Unpriced', nature: 'other' })
  await recordOperations(user, [
    {
      accountId: pea.id,
      assetId: priced.id,
      type: 'buy',
      quantity: 1,
      amount: 100,
      operatedOn: '2026-01-05',
    },
    {
      accountId: pea.id,
      assetId: unpriced.id,
      type: 'buy',
      quantity: 1,
      amount: 500,
      operatedOn: '2026-01-06',
    },
  ])

  await setManualPrice(user, priced.id, 100, '2026-02-01')

  const held = await positions(user, pea.id, { field: 'value', direction: 'desc' })
  assert.deepEqual(
    held.map((p) => p.assetName),
    ['Priced', 'Unpriced'],
  )

  // Reversed, the position with no price does not become the most valuable
  // one: what is unknown is not a small number.
  const reversed = await positions(user, pea.id, { field: 'value', direction: 'asc' })
  assert.deepEqual(
    reversed.map((p) => p.assetName),
    ['Priced', 'Unpriced'],
  )
})

test('holdings open on what weighs the most, not on the alphabet', async () => {
  const user = await seedUser()
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  const alpha = await declareAsset(user, { name: 'Alpha', nature: 'other' })
  const omega = await declareAsset(user, { name: 'Omega', nature: 'other' })
  await recordOperations(user, [
    { accountId: pea.id, assetId: alpha.id, type: 'buy', quantity: 1, amount: 100, operatedOn: '2026-01-05' },
    { accountId: pea.id, assetId: omega.id, type: 'buy', quantity: 1, amount: 900, operatedOn: '2026-01-06' },
  ])
  await setManualPrice(user, alpha.id, 100, '2026-02-01')
  await setManualPrice(user, omega.id, 900, '2026-02-01')

  const held = await positions(user, pea.id)
  assert.deepEqual(
    held.map((p) => p.assetName),
    ['Omega', 'Alpha'],
  )
})

test('an operation list orders in SQL, so its limit holds the right rows', async () => {
  const user = await seedUser()
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  const asset = await declareAsset(user, { name: 'Fund', nature: 'other' })
  await recordOperations(user, [
    { accountId: pea.id, assetId: asset.id, type: 'buy', quantity: 1, amount: 100, operatedOn: '2026-01-05' },
    { accountId: pea.id, assetId: asset.id, type: 'buy', quantity: 1, amount: 800, operatedOn: '2026-02-05' },
    { accountId: pea.id, assetId: asset.id, type: 'buy', quantity: 1, amount: 300, operatedOn: '2026-03-05' },
  ])

  const latest = await listOperations(user, { limit: 1 })
  assert.equal(Number(latest[0]!.amount), 300)

  const biggest = await listOperations(user, { sort: { field: 'amount', direction: 'desc' }, limit: 1 })
  assert.equal(Number(biggest[0]!.amount), 800)
})

test('a criterion no list offers falls back to its default order', async () => {
  // A criterion belonging to another list is not one this one has.
  assert.deepEqual(
    resolveSort(MOVEMENT_SORTS, DEFAULT_MOVEMENT_SORT, 'balance', 'desc'),
    DEFAULT_MOVEMENT_SORT,
  )
})
