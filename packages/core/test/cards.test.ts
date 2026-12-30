import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { DayShift } from '@abacus/ledger/vocabulary'
import { flowTotals } from '../src/services/reports.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, createCard, declareMovement } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

function schedule(statementDay: number, statementShift: DayShift, debitDay: number, debitShift: DayShift) {
  return { statementDay, statementShift, debitDay, debitShift }
}

async function seedLedger() {
  const user = await seedUser()
  const checking = await createAccount({
    userId: user,
    name: 'Checking',
    behavior: 'payment',
    openingBalance: 1000,
    openedOn: '2026-01-01',
  })
  const shop = await createActor(user, { name: 'Shop' })
  return { user, checking, shop }
}

/** Cut off on the 25th, debited on the last working day of the month. */
async function deferredCard(user: string, accountId: string) {
  return await createCard(user, {
    name: 'Gold',
    accountId,
    expiryMonth: '2029-09',
    debitMode: 'deferred',
    ...schedule(25, 'none', 31, 'previous'),
  })
}

test('a deferred purchase counts in the month it was bought when read by the month it is about', async () => {
  const { user, checking, shop } = await seedLedger()
  const card = await deferredCard(user, checking.id)
  await declareMovement(user, {
    happenedOn: '2026-09-26',
    amount: 120,
    sourceAccountId: checking.id,
    targetActorId: shop.id,
    cardId: card.id,
  })

  assert.equal((await flowTotals(user, '2026-09-01', '2026-09-30', 'accrual')).expenseGross, '120.00')
  assert.equal((await flowTotals(user, '2026-09-01', '2026-09-30')).expenseGross, '0.00')
  assert.equal((await flowTotals(user, '2026-10-01', '2026-10-31')).expenseGross, '120.00')
})
