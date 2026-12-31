import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { balanceSeries } from '@abacus/ledger'
import type { CalendarDate } from '@abacus/platform'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { closeShare, openClaims } from '../src/services/advances.ts'
import { spendingBreakdown } from '../src/services/reports.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, createCategory, declareMovement, listMovements } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

test('advances track partial refunds, net vs gross, and explicit write-off', async () => {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const restaurant = await createActor(user, { name: 'Restaurant' })
  const friend = await createActor(user, { name: 'Alex' })
  const dining = await createCategory(user, 'Dining')

  const advance = await declareMovement(user, {
    happenedOn: '2026-04-10',
    amount: 100,
    sourceAccountId: account.id,
    targetActorId: restaurant.id,
    categoryId: dining.id,
    refundShares: [{ debtorActorId: friend.id, amount: 100 }],
  })

  // Refunding must target an expense.
  const salary = await declareMovement(user, {
    happenedOn: '2026-04-11',
    amount: 20,
    sourceActorId: restaurant.id,
    targetAccountId: account.id,
  })
  await assert.rejects(
    declareMovement(user, {
      happenedOn: '2026-04-12',
      amount: 10,
      sourceActorId: friend.id,
      targetAccountId: account.id,
      refundsMovementId: salary.id,
    }),
    (e: DomainError) => e.code === 'advance_is_expense',
  )
  await declareMovement(user, {
    happenedOn: '2026-04-11',
    amount: 20,
    sourceAccountId: account.id,
    targetActorId: restaurant.id,
    categoryId: dining.id,
  })

  await declareMovement(user, {
    happenedOn: '2026-04-15',
    amount: 50,
    sourceActorId: friend.id,
    targetAccountId: account.id,
    refundsMovementId: advance.id,
  })

  const open = await openClaims(user)
  assert.equal(open.length, 1)
  assert.equal(open[0]!.movement!.id, advance.id)
  assert.equal(open[0]!.share.refunded, '50.00')

  // Gross keeps the full outflow; net deducts only what actually came back.
  // The row also carries the grouping id and the movement count, so a report
  // line can link to the movements behind it.
  const breakdown = await spendingBreakdown(user, '2026-04-01', '2026-04-30', 'category')
  assert.deepEqual(
    [...breakdown],
    [{ key: dining.id, label: 'Dining', gross: '120.00', net: '70.00', count: '2' }],
  )

  // "They will never pay the rest": the claim closes, the expense stays whole.
  await closeShare(user, open[0]!.share.id)
  assert.deepEqual(await openClaims(user), [])
  const after = await spendingBreakdown(user, '2026-04-01', '2026-04-30', 'category')
  assert.deepEqual(
    [...after],
    [{ key: dining.id, label: 'Dining', gross: '120.00', net: '70.00', count: '2' }],
  )
})

test('an advance refunded on the spot writes both movements at once', async () => {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const restaurant = await createActor(user, { name: 'Restaurant' })
  const friend = await createActor(user, { name: 'Alex' })

  const advance = await declareMovement(user, {
    happenedOn: '2026-08-18',
    amount: 50,
    sourceAccountId: account.id,
    targetActorId: restaurant.id,
    refundShares: [{ debtorActorId: friend.id, amount: 25 }],
    refundedNow: true,
  })

  // Nothing is owed any more, and the account only really lost the other half.
  assert.deepEqual(await openClaims(user), [])
  const day = '2026-08-18' as CalendarDate
  const [balance] = await balanceSeries(db(), user, { from: day, to: day })
  assert.equal(balance!.balance, '-25.00')
  const movements = await listMovements(user)
  assert.equal(movements.length, 2)
  assert.equal(movements.find((m) => m.kind === 'income')!.refundsMovementId, advance.id)
  assert.equal(movements.find((m) => m.id === advance.id)!.shares![0]!.refunded, '25.00')
})
