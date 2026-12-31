import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import * as commitments from '@abacus/commitments'
import { type CalendarDate, decimalText } from '@abacus/platform'
import { netOf } from '@abacus/recoveries'
import { db } from '../src/db/client.ts'
import { currentDayOf } from '../src/services/day.ts'
import { NO_RATES } from '../src/services/fx.ts'
import {
  flowMovements,
  flowTotals,
  monthlyFlows,
  spendingBreakdown,
  spendingByActivity,
  spendingByActor,
  spendingByCategoryGroup,
} from '../src/services/reports.ts'
import { cancelCommitment, confirmOccurrence, createFinancing, createSubscription } from './commitments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import {
  correctMovement,
  createAccount,
  createActor,
  createCategory,
  declareMovement,
  listMovements,
  refundShare,
} from './ledger.ts'

/*
 * What came back on an expense, or was received for a commitment, as the
 * analysis counts it. What each expense gets is proven in `@abacus/recoveries`:
 * here, that the analysis deducts that figure, and in which month.
 */

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const YEAR = ['2026-01-01', '2026-12-31'] as const

async function fixture() {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const shop = await createActor(user, { name: 'Shop' })
  const parent = await createActor(user, { name: 'Parent' })
  const friend = await createActor(user, { name: 'Friend' })
  const gym = () =>
    createSubscription(user, {
      label: 'Gym membership',
      actorId: shop.id,
      accountId: account.id,
      amount: 79,
      periodUnit: 'month',
      firstDueOn: '2026-01-05',
    })
  const received = (amount: number, on: string, commitmentId?: string, ghost = false) =>
    declareMovement(user, {
      happenedOn: on,
      amount,
      sourceActorId: parent.id,
      targetAccountId: account.id,
      reservesCommitmentId: commitmentId,
      ghost,
    })
  const spent = (amount: number, on: string, share?: number) =>
    declareMovement(user, {
      happenedOn: on,
      amount,
      sourceAccountId: account.id,
      targetActorId: shop.id,
      ...(share !== undefined && { refundShares: [{ debtorActorId: friend.id, amount: share }] }),
    })
  /** A purchase whose contract lists its installments in this order, whatever their days. */
  const purchase = async (lines: [dueOn: string, amount: number][]) => {
    const today = await currentDayOf(user)
    const installments = lines.map(([dueOn, amount]) => ({
      dueOn: dueOn as CalendarDate,
      amount: decimalText(amount),
    }))
    const terms = {
      ...{ label: 'Sofa', actorId: shop.id, accountId: account.id, installments },
      ...{ installmentsTotal: lines.length, firstDueOn: installments[0]!.dueOn },
    }
    return await db().begin((tx) => commitments.createFinancing(tx, user, terms, today, NO_RATES))
  }
  return { user, account, shop, parent, friend, gym, received, spent, purchase }
}

/** The net spent in each month of the year that has any. */
const netByMonth = async (user: string) =>
  Object.fromEntries(
    (await monthlyFlows(user, ...YEAR))
      .filter(({ expenseGross }) => expenseGross !== '0.00')
      .map(({ month, expenseNet }) => [month.slice(0, 7), expenseNet]),
  )

test('what is left of a reserve becomes an income on the day the commitment ends, and not before', async () => {
  const { user, gym, received } = await fixture()
  const { id } = await gym()
  await received(100, '2026-01-02', id)
  await received(150, '2026-02-15', id)
  for (let month = 0; month < 2; month++) await confirmOccurrence(user, id)
  assert.equal((await flowTotals(user, ...YEAR)).income, '0.00')

  await cancelCommitment(user, id, '2026-03-10')
  // February drew the 21 left of January's money: the 150 came after it.
  assert.deepEqual((await netOf(db(), user)).reserves.get(id), {
    ...{ received: '250.00', drawn: '100.00', remaining: '150.00' },
    releasedOn: '2026-03-10',
  })
  // The income of the cancellation month, nowhere else.
  assert.equal((await flowTotals(user, '2026-02-01', '2026-02-28')).income, '0.00')
  const march = await flowTotals(user, '2026-03-01', '2026-03-31')
  assert.equal(march.income, '150.00')
  assert.equal(march.incomeCount, '1')
  assert.equal((await flowTotals(user, '2026-03-01', '2026-03-31', 'accrual')).income, '150.00')
})

test('a ghost income gets back its part of what a commitment leaves, and no analysis counts it', async () => {
  const { user, parent, gym, received } = await fixture()
  const { id } = await gym()
  const counted = await received(100, '2026-01-02', id)
  await received(150, '2026-02-15', id, true)
  await confirmOccurrence(user, id)
  await cancelCommitment(user, id, '2026-03-10')
  // What is left goes back to the latest money first: 150 to the ghost, 21 to the other one.
  assert.equal((await netOf(db(), user)).reserves.get(id)?.remaining, '171.00')

  for (const reading of ['cash', 'accrual'] as const) {
    const { income, incomeCount } = await flowTotals(user, ...YEAR, reading)
    assert.deepEqual([income, incomeCount], ['21.00', '1'], reading)
    const { movements } = await flowMovements(user, ...YEAR, 'income', reading, { actorId: parent.id }, 10)
    assert.deepEqual(
      movements.map((movement) => [movement.id, movement.net]),
      [[counted.id, '21.00']],
      reading,
    )
  }
})

test('a financing paid off releases what its reserve holds beyond what it cost, in the month it ends', async () => {
  const { user, account, shop, received } = await fixture()
  const bike = await createFinancing(user, {
    ...{ label: 'Bike', actorId: shop.id, accountId: account.id },
    ...{ installmentsTotal: 2, totalAmount: 200, firstDueOn: '2026-02-01' },
  })
  await received(250, '2026-01-15', bike.id)
  await confirmOccurrence(user, bike.id)
  assert.equal((await flowTotals(user, ...YEAR)).income, '0.00')
  await confirmOccurrence(user, bike.id)
  assert.equal((await flowTotals(user, '2026-03-01', '2026-03-31')).income, '50.00')
  assert.equal((await flowTotals(user, '2026-02-01', '2026-02-28')).income, '0.00')
})

test('an income that no longer pays anything back is earned again, and the expense costs its whole price', async () => {
  const { user, spent } = await fixture()
  const dinner = await spent(90, '2026-03-05', 30)
  const refund = await refundShare(user, dinner.id, '2026-04-08')
  const read = async () => {
    const { expenseNet, income, incomeCount } = await flowTotals(user, ...YEAR)
    return { expenseNet, income, incomeCount }
  }
  assert.deepEqual(await read(), { expenseNet: '60.00', income: '0.00', incomeCount: '0' })

  await correctMovement(user, refund.id, { refundsShareId: null })
  assert.deepEqual(await read(), { expenseNet: '90.00', income: '30.00', incomeCount: '1' })
  assert.equal((await flowTotals(user, '2026-04-01', '2026-04-30')).income, '30.00')
  assert.deepEqual(
    (await spendingBreakdown(user, ...YEAR, 'actor', 'income')).map(({ label, net }) => [label, net]),
    [['Friend', '30.00']],
  )
})

test('paying an installment changes the net of no month already paid, whatever the contract lists first', async () => {
  const { user, received, purchase } = await fixture()
  const { id } = await purchase([
    ['2026-03-10', 60],
    ['2026-01-10', 60],
    ['2026-04-10', 60],
  ])
  await received(70, '2026-01-02', id)
  await confirmOccurrence(user, id)
  assert.deepEqual(await netByMonth(user), { '2026-01': '0.00' })
  await confirmOccurrence(user, id)
  assert.deepEqual(await netByMonth(user), { '2026-01': '0.00', '2026-03': '50.00' })
  await confirmOccurrence(user, id)
  assert.deepEqual(await netByMonth(user), { '2026-01': '0.00', '2026-03': '50.00', '2026-04': '60.00' })
  // What it costs in all is what the 70 leave of 180, in any order.
  assert.equal((await flowTotals(user, ...YEAR)).expenseNet, '110.00')
})

test('every reading of a period deducts the same money, that of the expenses it holds', async () => {
  const { user, gym, received, spent, purchase } = await fixture()
  const other = await seedUser('user-2')
  const food = await createCategory(user, 'Food', 'Living')
  const dinner = await spent(90, '2026-03-05', 30)
  await correctMovement(user, dinner.id, { categoryId: food.id })
  await refundShare(user, dinner.id, '2026-04-08')
  const membership = await gym()
  await received(100, '2026-01-02', membership.id)
  // Left out of the analyses, so what it would pay is not deducted there either.
  await received(500, '2026-01-03', membership.id, true)
  for (let month = 0; month < 3; month++) await confirmOccurrence(user, membership.id)
  const sofa = await purchase([
    ['2026-03-20', 60],
    ['2026-02-20', 60],
  ])
  await received(70, '2026-01-02', sofa.id)
  for (let line = 0; line < 2; line++) await confirmOccurrence(user, sofa.id)

  // The net of each expense, as its module gives it, added up by month here.
  const { byMovement } = await netOf(db(), user)
  const cents = new Map<string, number>()
  for (const { id, kind, happenedOn, amount } of await listMovements(user)) {
    if (kind !== 'expense') continue
    const month = happenedOn.slice(0, 7)
    const net = Number(amount) - Number(byMovement.get(id)?.counted ?? 0)
    cents.set(month, (cents.get(month) ?? 0) + Math.round(net * 100))
  }
  const added = Object.fromEntries([...cents].sort().map(([month, sum]) => [month, (sum / 100).toFixed(2)]))
  assert.deepEqual(added, { '2026-01': '0.00', '2026-02': '58.00', '2026-03': '189.00' })
  assert.deepEqual(await netByMonth(user), added)

  const total = '247.00'
  const sum = (rows: { net: string }[]) => rows.reduce((all, { net }) => all + Number(net), 0).toFixed(2)
  assert.equal((await flowTotals(user, ...YEAR)).expenseNet, total)
  assert.equal(sum(await spendingBreakdown(user, ...YEAR, 'category')), total)
  assert.equal(sum(await spendingByCategoryGroup(user, ...YEAR)), total)
  assert.equal(sum(await spendingByActivity(user, ...YEAR)), total)
  assert.equal(sum((await spendingByActor(user, ...YEAR)).flatMap((actor) => actor.categories)), total)
  const { movements, rest } = await flowMovements(user, ...YEAR, 'expense', 'cash', {}, 2)
  // Sorted on the net, then cut: January's occurrence costs nothing and closes the list.
  assert.deepEqual(
    movements.map(({ net }) => net),
    ['79.00', '60.00'],
  )
  assert.equal(sum([...movements, rest!]), total)

  assert.equal((await flowTotals(other, ...YEAR)).expenseNet, '0.00')
})
