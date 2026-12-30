import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { createAccount } from '../src/services/accounts.ts'
import { createActor } from '../src/services/actors.ts'
import { createActivity, createCategory } from '../src/services/catalog.ts'
import { declareMovement, listMovements, readMovement } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

test('reads one movement as the list reads it, and only for its owner', async () => {
  const user = await seedUser('user-1')
  const other = await seedUser('user-2')
  const checking = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const shop = await createActor(user, { name: 'Shop' })
  const friend = await createActor(user, { name: 'Friend' })

  const advance = await declareMovement(user, {
    happenedOn: '2026-03-01',
    amount: 60,
    sourceAccountId: checking.id,
    targetActorId: shop.id,
    refundShares: [{ debtorActorId: friend.id, amount: 60 }],
  })
  await declareMovement(user, {
    happenedOn: '2026-03-05',
    amount: 20,
    sourceActorId: friend.id,
    targetAccountId: checking.id,
    refundsMovementId: advance.id,
  })

  const read = await readMovement(user, advance.id)
  assert.equal(read!.id, advance.id)
  // What only the list derives comes with it: who owes what, and what came back.
  assert.equal(read!.refunded, '20.00')
  assert.equal(read!.shares![0]!.debtorActorId, friend.id)
  // Both ends of the link read back: the refund names its expense, the share its refunds.
  const [refund] = await listMovements(user, { refundsShareIds: [read!.shares![0]!.id] })
  assert.equal(refund!.amount, '20.00')
  assert.equal((await readMovement(user, refund!.id))!.refundsMovementId, advance.id)

  assert.equal(await readMovement(other, advance.id), null)
})

test('filters on what carries no category or no activity', async () => {
  const user = await seedUser()
  const checking = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const savings = await createAccount({ userId: user, name: 'Savings', behavior: 'savings' })
  const shop = await createActor(user, { name: 'Shop' })
  const groceries = await createCategory(user, 'Groceries')
  const freelance = await createActivity(user, { name: 'Freelance' })

  const categorised = await declareMovement(user, {
    happenedOn: '2026-01-05',
    amount: 30,
    sourceAccountId: checking.id,
    targetActorId: shop.id,
    categoryId: groceries.id,
    activityId: freelance.id,
  })
  const bare = await declareMovement(user, {
    happenedOn: '2026-01-06',
    amount: 12,
    sourceAccountId: checking.id,
    targetActorId: shop.id,
  })
  const bareIncome = await declareMovement(user, {
    happenedOn: '2026-01-07',
    amount: 100,
    sourceActorId: shop.id,
    targetAccountId: checking.id,
  })
  const transfer = await declareMovement(user, {
    happenedOn: '2026-01-08',
    amount: 200,
    sourceAccountId: checking.id,
    targetAccountId: savings.id,
  })
  const friend = await createActor(user, { name: 'Friend' })
  const advance = await declareMovement(user, {
    happenedOn: '2026-01-09',
    amount: 40,
    sourceAccountId: checking.id,
    targetActorId: shop.id,
    categoryId: groceries.id,
    refundShares: [{ debtorActorId: friend.id, amount: 40 }],
  })
  const refund = await declareMovement(user, {
    happenedOn: '2026-01-10',
    amount: 40,
    sourceActorId: friend.id,
    targetAccountId: checking.id,
    refundsMovementId: advance.id,
  })

  const ids = (movements: { id: string }[]) => movements.map((m) => m.id).sort()

  // A transfer can carry no category, and a refund's is its advance's: neither
  // is one left to categorise.
  assert.deepEqual(ids(await listMovements(user, { categoryId: null })), ids([bare, bareIncome]))
  assert.deepEqual(ids(await listMovements(user, { categoryId: null, kind: 'expense' })), [bare.id])
  assert.deepEqual(ids(await listMovements(user, { categoryId: groceries.id })), ids([categorised, advance]))
  assert.deepEqual(
    ids(await listMovements(user, { activityId: null })),
    ids([bare, bareIncome, transfer, advance, refund]),
  )
  assert.equal((await listMovements(user)).length, 6)
})
