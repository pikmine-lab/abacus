import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { createAccount } from '../src/services/accounts.ts'
import { createActor } from '../src/services/actors.ts'
import {
  correctMovement,
  declareMovement,
  listMovements,
  refundShare,
  selectionTotals,
} from '../src/services/movements.ts'
import { flowTotals, monthlyFlows, spendingBreakdown } from '../src/services/reports.ts'
import { seedUser, setupDb, shareOf, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

async function fixture(user: string) {
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const savings = await createAccount({ userId: user, name: 'Savings', behavior: 'savings' })
  const insurer = await createActor(user, { name: 'Insurer' })
  const shop = await createActor(user, { name: 'Shop' })
  return { account, savings, insurer, shop }
}

test('a ghost movement enters no analysis, in either reading', async () => {
  const user = await seedUser()
  const { account, insurer, shop } = await fixture(user)

  await declareMovement(user, {
    happenedOn: '2026-08-10',
    amount: 40,
    sourceAccountId: account.id,
    targetActorId: shop.id,
  })
  // A claim settled after a flood: it reached the account and says nothing
  // about the month.
  await declareMovement(user, {
    happenedOn: '2026-08-12',
    amount: 3200,
    sourceActorId: insurer.id,
    targetAccountId: account.id,
    ghost: true,
  })

  for (const reading of ['cash', 'accrual'] as const) {
    const august = await flowTotals(user, '2026-08-01', '2026-08-31', reading)
    assert.equal(august.income, '0.00', reading)
    assert.equal(august.incomeCount, '0', reading)
    assert.equal(august.expenseNet, '40.00', reading)

    const byActor = await spendingBreakdown(user, '2026-08-01', '2026-08-31', 'actor', 'income', reading)
    assert.equal(byActor.length, 0, reading)

    const [month] = await monthlyFlows(user, '2026-08-01', '2026-08-31', reading)
    assert.equal(month!.income, '0.00', reading)
  }
})

test('the movement list still shows a ghost, its totals no longer count it', async () => {
  const user = await seedUser()
  const { account, insurer, shop } = await fixture(user)

  await declareMovement(user, {
    happenedOn: '2026-08-10',
    amount: 40,
    sourceAccountId: account.id,
    targetActorId: shop.id,
  })
  await declareMovement(user, {
    happenedOn: '2026-08-12',
    amount: 3200,
    sourceActorId: insurer.id,
    targetAccountId: account.id,
    ghost: true,
  })

  const filters = { from: '2026-08-01', to: '2026-08-31' }
  const movements = await listMovements(user, filters)
  assert.equal(movements.length, 2)

  const selection = await selectionTotals(user, filters)
  // The count says how many rows the list holds; the sums answer what the
  // Analyse screen answers for the same window.
  assert.equal(selection.count, '2')
  assert.equal(selection.income, '0.00')
  assert.equal(selection.expense, '40.00')
})

test('a refund declared a ghost stops reducing what the period cost', async () => {
  const user = await seedUser()
  const { account, shop } = await fixture(user)
  const colleague = await createActor(user, { name: 'Colleague' })

  const advance = await declareMovement(user, {
    happenedOn: '2026-08-10',
    amount: 120,
    sourceAccountId: account.id,
    targetActorId: shop.id,
    refundShares: [{ debtorActorId: colleague.id, amount: 90 }],
  })
  const refund = await refundShare(user, await shareOf(advance.id), { on: '2026-08-15' })
  assert.equal((await flowTotals(user, '2026-08-01', '2026-08-31')).expenseNet, '30.00')

  await correctMovement(user, refund.id, { ghost: true })
  const totals = await flowTotals(user, '2026-08-01', '2026-08-31')
  assert.equal(totals.expenseGross, '120.00')
  assert.equal(totals.expenseNet, '120.00')
})
