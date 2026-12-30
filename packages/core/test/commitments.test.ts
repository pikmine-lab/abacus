import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { DomainError } from '../src/domain/errors.ts'
import { addPeriod } from '../src/domain/period.ts'
import {
  cancelCommitment,
  confirmNextOccurrence,
  createFinancing,
  financingSchedule,
  listCommitmentsWithProgress,
  pendingOccurrences,
  reviseSchedule,
} from '../src/services/commitments.ts'
import { correctMovement } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, deleteMovement, listMovements } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

test('adds periods with end-of-month clamping', () => {
  assert.equal(addPeriod('2026-01-31', 'month', 1), '2026-02-28')
  assert.equal(addPeriod('2026-01-15', 'month', 1), '2026-02-15')
  assert.equal(addPeriod('2026-11-30', 'month', 3), '2027-02-28')
  assert.equal(addPeriod('2026-01-01', 'week', 2), '2026-01-15')
  assert.equal(addPeriod('2026-03-10', 'year', 1), '2027-03-10')
})

test('a paid-off financing is closed on the day of its last payment, and reopens when a payment is undone', async () => {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const store = await createActor(user, { name: 'Store' })
  const financing = await createFinancing(user, {
    label: 'Phone x2',
    actorId: store.id,
    accountId: account.id,
    totalAmount: 400,
    installmentsTotal: 2,
    firstDueOn: '2026-01-15',
  })
  const running = async () => (await listCommitmentsWithProgress(user)).map((c) => c.id)
  const everything = async () =>
    (await listCommitmentsWithProgress(user, false)).find((c) => c.id === financing.id)!

  await confirmNextOccurrence(user, financing.id)
  assert.deepEqual(await running(), [financing.id])
  assert.equal((await everything()).settledOn, null)

  const last = (await confirmNextOccurrence(user, financing.id, { happenedOn: '2026-02-17' })).movement
  assert.deepEqual(await running(), [])
  assert.equal((await everything()).settledOn, '2026-02-17')
  assert.equal((await everything()).cancelledOn, null)
  await assert.rejects(
    cancelCommitment(user, financing.id),
    (e: DomainError) => e.code === 'financing_settled',
  )

  // The last payment was a mistake: the installment is owed again, so the plan runs again.
  await deleteMovement(user, last.id)
  assert.deepEqual(await running(), [financing.id])
  assert.equal((await everything()).settledOn, null)
})

test('the default schedule spreads the rounding onto the last installment', async () => {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const store = await createActor(user, { name: 'Store' })

  // 1000 in 3 is not divisible: the plan must still add up to 1000 exactly.
  const financing = await createFinancing(user, {
    label: 'Vélo en 3x',
    actorId: store.id,
    accountId: account.id,
    totalAmount: 1000,
    installmentsTotal: 3,
    firstDueOn: '2026-03-10',
  })
  const schedule = await financingSchedule(user, financing.id)
  assert.deepEqual(
    schedule.map((i) => [i.dueOn, i.amount]),
    [
      ['2026-03-10', '333.33'],
      ['2026-04-10', '333.33'],
      ['2026-05-10', '333.34'],
    ],
  )
  const sum = schedule.reduce((total, i) => total + Math.round(Number(i.amount) * 100), 0)
  assert.equal(sum, 100000)
})

test('deleting a confirmed installment puts it back on the plan', async () => {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const store = await createActor(user, { name: 'Store' })
  const financing = await createFinancing(user, {
    label: 'Écran en 2x',
    actorId: store.id,
    accountId: account.id,
    totalAmount: 600,
    installmentsTotal: 2,
    firstDueOn: '2026-04-10',
  })

  const paid = (await confirmNextOccurrence(user, financing.id)).movement
  let tracked = (await listCommitmentsWithProgress(user)).find((c) => c.id === financing.id)!
  assert.equal(tracked.progress!.paidInstallments, 1)
  assert.equal(tracked.nextDueOn, '2026-05-10')

  // Confirmed by mistake: removing the movement owes the installment again and
  // moves the plan back onto it, instead of skipping it silently.
  await deleteMovement(user, paid.id)
  tracked = (await listCommitmentsWithProgress(user)).find((c) => c.id === financing.id)!
  assert.equal(tracked.progress!.paidInstallments, 0)
  assert.equal(tracked.progress!.remainingDue, 600)
  assert.equal(tracked.nextDueOn, '2026-04-10')
  assert.equal((await pendingOccurrences(user, '2026-12-31')).length, 2)
})

async function financingFixture(user: string) {
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const store = await createActor(user, { name: 'Store' })
  const financing = await createFinancing(user, {
    label: 'Cuisine',
    actorId: store.id,
    accountId: account.id,
    totalAmount: 3000,
    installmentsTotal: 3,
    firstDueOn: '2026-02-01',
    installments: [
      { dueOn: '2026-02-01', amount: 1500 },
      { dueOn: '2026-03-05', amount: 900 },
      { dueOn: '2026-04-05', amount: 600 },
    ],
  })
  return { account, store, financing }
}

async function trackedFinancing(user: string, id: string) {
  return (await listCommitmentsWithProgress(user)).find((c) => c.id === id)!
}

test('revising a settled installment corrects the movement that paid it', async () => {
  const user = await seedUser()
  const { financing } = await financingFixture(user)
  const paid = (await confirmNextOccurrence(user, financing.id)).movement
  const schedule = await financingSchedule(user, financing.id)

  // The deposit really was 1 400: the plan and the movement say so together.
  await reviseSchedule(
    user,
    financing.id,
    schedule.map((i) => ({ id: i.id, dueOn: i.dueOn, amount: i.position === 1 ? 1400 : Number(i.amount) })),
  )

  const movements = await listMovements(user, { commitmentId: financing.id })
  assert.equal(movements[0]!.id, paid.id)
  assert.equal(movements[0]!.amount, '1400.00')

  const tracked = await trackedFinancing(user, financing.id)
  assert.equal(tracked.progress!.paidTotal, '1400.00')
  assert.equal(tracked.totalAmount, '2900.00')
  assert.equal(tracked.progress!.remainingDue, 1500)
})

test('dropping a settled installment deletes the movement that paid it', async () => {
  const user = await seedUser()
  const { financing } = await financingFixture(user)
  await confirmNextOccurrence(user, financing.id)
  const schedule = await financingSchedule(user, financing.id)

  // That first installment was never owed: the line and its movement go together.
  await reviseSchedule(
    user,
    financing.id,
    schedule
      .filter((i) => i.position > 1)
      .map((i) => ({ id: i.id, dueOn: i.dueOn, amount: Number(i.amount) })),
  )

  assert.equal((await listMovements(user, { commitmentId: financing.id })).length, 0)
  const tracked = await trackedFinancing(user, financing.id)
  assert.equal(tracked.progress!.paidInstallments, 0)
  assert.equal(tracked.totalAmount, '1500.00')
  assert.equal(tracked.progress!.remainingDue, 1500)
  assert.equal(tracked.nextDueOn, '2026-03-05')
})

test('correcting the movement of an installment realigns the plan', async () => {
  const user = await seedUser()
  const { financing } = await financingFixture(user)
  const paid = (await confirmNextOccurrence(user, financing.id)).movement

  // Typed 1 500 instead of 1 450: correcting the movement corrects the plan.
  await correctMovement(user, paid.id, { amount: 1450 })

  const schedule = await financingSchedule(user, financing.id)
  assert.equal(schedule[0]!.amount, '1450.00')
  const tracked = await trackedFinancing(user, financing.id)
  assert.equal(tracked.progress!.paidTotal, '1450.00')
  assert.equal(tracked.totalAmount, '2950.00')
})

test('a settled installment and its movement keep the same date, edited from either side', async () => {
  const user = await seedUser()
  const { financing } = await financingFixture(user)
  const paid = (await confirmNextOccurrence(user, financing.id)).movement

  // Debited two days late: the settled line says the payment, not the intent.
  await correctMovement(user, paid.id, { happenedOn: '2026-02-03' })
  let schedule = await financingSchedule(user, financing.id)
  assert.equal(schedule[0]!.dueOn, '2026-02-03')

  // And back from the schedule side: the movement follows.
  await reviseSchedule(
    user,
    financing.id,
    schedule.map((i) => ({
      id: i.id,
      dueOn: i.position === 1 ? '2026-02-05' : i.dueOn,
      amount: Number(i.amount),
    })),
  )
  schedule = await financingSchedule(user, financing.id)
  assert.equal(schedule[0]!.dueOn, '2026-02-05')
  const movements = await listMovements(user, { commitmentId: financing.id })
  assert.equal(movements[0]!.happenedOn, '2026-02-05')

  // The plan's cursor still points at the first unpaid installment.
  const tracked = await trackedFinancing(user, financing.id)
  assert.equal(tracked.nextDueOn, '2026-03-05')
})
