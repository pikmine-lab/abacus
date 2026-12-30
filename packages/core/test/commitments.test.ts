import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { addPeriod } from '../src/domain/period.ts'
import { createFinancing, financingSchedule } from '../src/services/commitments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor } from './ledger.ts'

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
