import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { DomainError } from '../src/domain/errors.ts'
import type { DayShift } from '../src/domain/types.ts'
import { createAccount } from '../src/services/accounts.ts'
import { createActor } from '../src/services/actors.ts'
import { recordBalanceCheck } from '../src/services/balanceChecks.ts'
import { confirmStatement, createCard } from '../src/services/cards.ts'
import {
  confirmNextOccurrence,
  createFinancing,
  createSubscription,
  editCommitment,
  financingSchedule,
  moveAccount,
} from '../src/services/commitments.ts'
import { declareMovement } from '../src/services/movements.ts'
import { flowTotals } from '../src/services/reports.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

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

test('a subscription billed to a deferred card is confirmed as a purchase on it', async () => {
  const { user, checking, shop } = await seedLedger()
  const card = await deferredCard(user, checking.id)
  const streaming = await createSubscription(user, {
    label: 'Streaming',
    actorId: shop.id,
    accountId: checking.id,
    amount: 13,
    periodUnit: 'month',
    firstDueOn: '2026-09-26',
    cardId: card.id,
  })
  assert.equal(streaming.cardId, card.id)

  const { movement } = await confirmNextOccurrence(user, streaming.id)
  assert.equal(movement.cardId, card.id)
  assert.equal(movement.purchasedOn, '2026-09-26')
  assert.equal(movement.happenedOn, '2026-10-30')
  assert.equal(movement.accrualMonth, null)
  assert.equal(movement.countedInMonth, '2026-09-01')
})

test('a subscription moved to another account is paid there without its card', async () => {
  const { user, checking, shop } = await seedLedger()
  const card = await deferredCard(user, checking.id)
  const other = await createAccount({ userId: user, name: 'Other', behavior: 'payment' })
  const streaming = await createSubscription(user, {
    label: 'Streaming',
    actorId: shop.id,
    accountId: checking.id,
    amount: 13,
    periodUnit: 'month',
    firstDueOn: '2026-09-26',
    cardId: card.id,
  })
  await moveAccount(user, streaming.id, other.id, '2026-09-01')

  const { movement } = await confirmNextOccurrence(user, streaming.id)
  assert.equal(movement.sourceAccountId, other.id)
  assert.equal(movement.cardId, null)
  assert.equal(movement.happenedOn, '2026-09-26')
})

test('only an outgoing subscription on the card account is billed to it', async () => {
  const { user, checking, shop } = await seedLedger()
  const card = await deferredCard(user, checking.id)
  const other = await createAccount({ userId: user, name: 'Other', behavior: 'payment' })
  const base = {
    label: 'Streaming',
    actorId: shop.id,
    amount: 13,
    periodUnit: 'month' as const,
    firstDueOn: '2026-09-26',
    cardId: card.id,
  }

  await assert.rejects(
    createSubscription(user, { ...base, accountId: checking.id, direction: 'incoming' }),
    (e: DomainError) => e.code === 'card_needs_expense',
  )
  await assert.rejects(
    createSubscription(user, { ...base, accountId: other.id }),
    (e: DomainError) => e.code === 'card_other_account',
  )
  const plain = await createSubscription(user, { ...base, cardId: undefined, accountId: checking.id })
  const billed = await editCommitment(user, plain.id, { cardId: card.id })
  assert.equal(billed.cardId, card.id)
  const direct = await editCommitment(user, plain.id, { cardId: null })
  assert.equal(direct.cardId, null)
})

test('a financing charged to a deferred card leaves the account with its statement, and its schedule keeps the day it was charged', async () => {
  const { user, checking, shop } = await seedLedger()
  const card = await deferredCard(user, checking.id)
  const sofa = await createFinancing(user, {
    label: 'Sofa',
    actorId: shop.id,
    accountId: checking.id,
    totalAmount: 900,
    installmentsTotal: 3,
    firstDueOn: '2026-01-26',
    cardId: card.id,
  })
  assert.equal(sofa.cardId, card.id)

  // Charged after the January cut-off: expected on Friday, February 27th.
  const { movement } = await confirmNextOccurrence(user, sofa.id)
  assert.equal(movement.cardId, card.id)
  assert.equal(movement.purchasedOn, '2026-01-26')
  assert.equal(movement.happenedOn, '2026-02-27')
  assert.equal((await recordBalanceCheck(user, checking.id, 1000, '2026-02-10')).gap, 0)

  const [first] = await financingSchedule(user, sofa.id)
  assert.equal(first!.movementId, movement.id)
  assert.equal(first!.dueOn, '2026-01-26')

  // Stating the debit moves the movement, not the day the installment was charged.
  await confirmStatement(user, movement.cardStatementId!, '2026-02-26')
  assert.equal((await financingSchedule(user, sofa.id))[0]!.dueOn, '2026-01-26')
  assert.equal((await recordBalanceCheck(user, checking.id, 700, '2026-02-26')).gap, 0)
})

test('a financing is charged to a card of its own account, and the card can be set or cleared afterwards', async () => {
  const { user, checking, shop } = await seedLedger()
  const card = await deferredCard(user, checking.id)
  const other = await createAccount({ userId: user, name: 'Other', behavior: 'payment' })
  const base = {
    label: 'Sofa',
    actorId: shop.id,
    totalAmount: 900,
    installmentsTotal: 3,
    firstDueOn: '2026-01-26',
  }

  await assert.rejects(
    createFinancing(user, { ...base, accountId: other.id, cardId: card.id }),
    (e: DomainError) => e.code === 'card_other_account',
  )
  const plain = await createFinancing(user, { ...base, accountId: checking.id })
  assert.equal(plain.cardId, null)
  assert.equal((await editCommitment(user, plain.id, { cardId: card.id })).cardId, card.id)
  assert.equal((await editCommitment(user, plain.id, { cardId: null })).cardId, null)
})
