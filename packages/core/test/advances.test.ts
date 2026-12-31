import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { claimState } from '../src/domain/advance.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { openClaims } from '../src/services/advances.ts'
import { correctMovement } from '../src/services/movements.ts'
import { flowTotals } from '../src/services/reports.ts'
import { confirmOccurrence, createFinancing } from './commitments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement, listMovements } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const code = (expected: string) => (err: unknown) => (err as DomainError).code === expected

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

test('a refund comes from its debtor and never exceeds the share', async () => {
  const { user, lea, marc, bill, income } = await fixture()
  const dinner = await bill(90, [{ debtorActorId: lea.id, amount: 30 }])
  const [claim] = await openClaims(user)

  await assert.rejects(
    income(marc.id, 10, '2026-10-06', { refundsShareId: claim!.share.id }),
    code('refund_other_debtor'),
  )
  await assert.rejects(
    income(lea.id, 31, '2026-10-06', { refundsMovementId: dinner.id }),
    code('refund_above_share'),
  )
  await income(lea.id, 20, '2026-10-06', { refundsMovementId: dinner.id })
  await assert.rejects(
    income(lea.id, 11, '2026-10-07', { refundsMovementId: dinner.id }),
    code('refund_above_share'),
  )
})

test('a refund linked to an expense that owed nothing yet creates the share it pays back', async () => {
  const { user, lea, marc, bill, income } = await fixture()
  const dinner = await bill(90, [{ debtorActorId: lea.id, amount: 30 }])

  // Marc paid before the bill was even declared an advance for him.
  await income(marc.id, 25, '2026-10-04', { refundsMovementId: dinner.id })
  const [row] = await listMovements(user, { advances: 'open' })
  assert.deepEqual(
    row!.shares!.map((s) => [s.debtorActorId, s.amount, s.refunded]),
    [
      [lea.id, '30.00', '0.00'],
      [marc.id, '25.00', '25.00'],
    ],
  )
  // Only within what is left of the bill.
  await assert.rejects(
    income(lea.id, 40, '2026-10-06', { refundsMovementId: (await bill(30)).id }),
    code('advance_amount_too_large'),
  )
})

test('an income already declared is linked afterwards, moved, and unlinked', async () => {
  const { user, lea, bill, income } = await fixture()
  const first = await bill(60, [{ debtorActorId: lea.id, amount: 20 }])
  const second = await bill(40)
  const paid = await income(lea.id, 20)
  assert.equal(paid.refundsShareId, null)

  const linked = await correctMovement(user, paid.id, { refundsMovementId: first.id })
  assert.notEqual(linked.refundsShareId, null)
  assert.deepEqual(await openClaims(user), [])

  // Linked to the wrong bill: moved onto the other, whose share it creates.
  await correctMovement(user, paid.id, { refundsMovementId: second.id })
  const claims = await openClaims(user)
  assert.deepEqual(
    claims.map((c) => [c.movement!.id, c.remaining]),
    [[first.id, 20]],
  )

  // Unlinked, it is a plain income again, counted as one.
  const plain = await correctMovement(user, paid.id, { refundsMovementId: null })
  assert.equal(plain.refundsShareId, null)
  assert.equal((await flowTotals(user, '2026-10-01', '2026-10-31')).income, '20.00')
})

/** An instalment purchase made for someone else: three instalments of 100. */
async function financed() {
  const f = await fixture()
  const shop = await createActor(f.user, { name: 'Shop' })
  const plan = await createFinancing(f.user, {
    label: 'Laptop',
    actorId: shop.id,
    accountId: f.account.id,
    installmentsTotal: 3,
    totalAmount: 300,
    firstDueOn: '2026-07-01',
    refundShares: [{ debtorActorId: f.lea.id, amount: 300, perOccurrence: false }],
  })
  return { ...f, plan }
}

test('a refund linked to an instalment pays the claim its sender has on the total', async () => {
  const { user, lea, marc, plan, income } = await financed()
  const movement = await confirmOccurrence(user, plan.id)
  const [claim] = await openClaims(user)

  // Lea owes on the total: linked to the instalment, the money goes to that claim.
  const paid = await income(lea.id, 100, '2026-07-05', { refundsMovementId: movement.id })
  assert.equal(paid.refundsShareId, claim!.share.id)
  const [after] = await openClaims(user)
  assert.equal(after!.remaining, 200)

  // The claim takes the whole instalment: nobody else can owe a share of it.
  await assert.rejects(
    income(marc.id, 10, '2026-07-06', { refundsMovementId: movement.id }),
    code('advance_amount_too_large'),
  )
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
