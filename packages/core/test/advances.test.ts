import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { claimState } from '../src/domain/advance.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement, listMovements } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

async function fixture() {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const restaurant = await createActor(user, { name: 'Restaurant' })
  const lea = await createActor(user, { name: 'Lea' })
  const marc = await createActor(user, { name: 'Marc' })
  const bill = (
    amount: number,
    shares: { debtorActorId: string; amount: number }[] = [],
    on = '2026-10-05',
  ) =>
    declareMovement(user, {
      happenedOn: on,
      amount,
      sourceAccountId: account.id,
      targetActorId: restaurant.id,
      refundShares: shares,
    })
  const income = (from: string, amount: number, on = '2026-10-06', link: object = {}) =>
    declareMovement(user, {
      happenedOn: on,
      amount,
      sourceActorId: from,
      targetAccountId: account.id,
      ...link,
    })
  return { user, account, restaurant, lea, marc, bill, income }
}

test('the claim state of an expense reads across its shares', () => {
  const share = (amount: string, refunded: string, closed = false) => ({ amount, refunded, closed })
  assert.equal(claimState({ shares: [] }), null)
  assert.equal(claimState({ shares: [share('30', '30'), share('30', '0')] }), 'open')
  assert.equal(claimState({ shares: [share('30', '30'), share('30', '10', true)] }), 'written_off')
  assert.equal(claimState({ shares: [share('30', '30'), share('30', '30', true)] }), 'settled')
})

test('an expense declared after its refunds came in links them, creating the shares they pay', async () => {
  const { user, account, restaurant, lea, marc, income } = await fixture()
  const fromLea = await income(lea.id, 30, '2026-10-02')
  const fromMarc = await income(marc.id, 20, '2026-10-03')
  const dinner = await declareMovement(user, {
    happenedOn: '2026-10-05',
    amount: 90,
    sourceAccountId: account.id,
    targetActorId: restaurant.id,
    refundShares: [{ debtorActorId: lea.id, amount: 30 }],
    refundedBy: [fromLea.id, fromMarc.id],
  })
  const [row] = await listMovements(user, { advances: 'settled' })
  assert.equal(row!.id, dinner.id)
  assert.deepEqual(
    row!.shares!.map((s) => [s.debtorActorId, s.amount, s.refunded]),
    [
      [lea.id, '30.00', '30.00'],
      [marc.id, '20.00', '20.00'],
    ],
  )
})
