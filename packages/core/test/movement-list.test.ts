import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { createAccount } from '../src/services/accounts.ts'
import { createActor } from '../src/services/actors.ts'
import { closeShare } from '../src/services/advances.ts'
import { createCard } from '../src/services/cards.ts'
import { createActivity, createCategory } from '../src/services/catalog.ts'
import { confirmNextOccurrence, createSubscription } from '../src/services/commitments.ts'
import { declareInvoice } from '../src/services/invoices.ts'
import {
  correctMovement,
  type DeclareMovementInput,
  declareMovement,
  listMovements,
  type MovementFilters,
  refundShare,
  selectionTotals,
} from '../src/services/movements.ts'
import { seedUser, setupDb, shareOf, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

/**
 * A ledger where every filter has something to keep, something to leave out,
 * and a ghost among what it keeps. Inside a kind each amount that counts is
 * twice the one before, so a sum says which movements it added up; the ghosts
 * are the hundreds.
 */
async function ledger() {
  const user = await seedUser()
  const checking = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const savings = await createAccount({ userId: user, name: 'Savings', behavior: 'savings' })
  const card = await createCard(user, {
    name: 'Visa',
    accountId: checking.id,
    expiryMonth: '2030-01',
    debitMode: 'immediate',
  })
  const food = await createCategory(user, 'Food')
  const freelance = await createActivity(user, {
    name: 'Freelance',
    kind: 'business',
    startedOn: '2026-01-01',
  })
  const shop = await createActor(user, { name: 'Shop' })
  const host = await createActor(user, { name: 'Host' })
  const client = await createActor(user, { name: 'Client' })
  const friend = await createActor(user, { name: 'Friend' })
  const parent = await createActor(user, { name: 'Parent' })

  const spend = (
    day: string,
    amount: number,
    more: Partial<DeclareMovementInput> = {},
    accountId = checking.id,
  ) =>
    declareMovement(user, {
      happenedOn: `2026-03-${day}`,
      amount,
      sourceAccountId: accountId,
      targetActorId: shop.id,
      ...more,
    })
  const receive = (
    day: string,
    amount: number,
    sourceActorId: string,
    more: Partial<DeclareMovementInput> = {},
  ) =>
    declareMovement(user, {
      happenedOn: `2026-03-${day}`,
      amount,
      sourceActorId,
      targetAccountId: checking.id,
      ...more,
    })
  const owes = (debtorActorId: string, amount: number) => ({ debtorActorId, amount })

  const groceries = await spend('01', 1, { categoryId: food.id, cardId: card.id })
  const hosting = await spend('02', 2, { targetActorId: host.id, activityId: freelance.id })
  const open = await spend('03', 4, { categoryId: food.id, refundShares: [owes(friend.id, 4)] })
  const settled = await spend('04', 8, { categoryId: food.id, refundShares: [owes(friend.id, 1)] })
  const settledRefund = await refundShare(user, await shareOf(settled.id), { on: '2026-03-05' })
  // Two debtors: one paid back, the other never will.
  const writtenOff = await spend(
    '06',
    16,
    { refundShares: [owes(friend.id, 2), owes(parent.id, 3)] },
    savings.id,
  )
  const shares = (await listMovements(user, { id: writtenOff.id }))[0]!.shares!
  const owedBy = (actorId: string) => shares.find((s) => s.debtorActorId === actorId)!.id
  const friendShare = owedBy(friend.id)
  const writtenOffRefund = await refundShare(user, friendShare, { on: '2026-03-07' })
  await closeShare(user, owedBy(parent.id))

  const saved = await declareMovement(user, {
    happenedOn: '2026-03-08',
    amount: 64,
    sourceAccountId: checking.id,
    targetAccountId: savings.id,
  })
  // Paid in March, about February.
  const mission = await receive('09', 4, client.id, { activityId: freelance.id, accrualMonth: '2026-02' })

  const gym = await createSubscription(user, {
    label: 'Gym membership',
    actorId: host.id,
    accountId: checking.id,
    amount: 32,
    periodUnit: 'month',
    firstDueOn: '2026-03-10',
  })
  const occurrence = (await confirmNextOccurrence(user, gym.id)).movement
  const forGym = await receive('11', 8, parent.id, { reservesCommitmentId: gym.id })
  const invoice = await declareInvoice(user, {
    activityId: freelance.id,
    actorId: client.id,
    issuedOn: '2026-03-01',
    baseAmount: 16,
    vatRate: 0,
  })
  const invoicePaid = await receive('12', 16, client.id, {
    activityId: freelance.id,
    invoiceId: invoice.id,
  })

  const ghostOpen = await spend('13', 100, {
    categoryId: food.id,
    cardId: card.id,
    ghost: true,
    refundShares: [owes(friend.id, 100)],
  })
  const ghostSettled = await spend('14', 200, { ghost: true, refundShares: [owes(friend.id, 100)] })
  const ghostRefund = await refundShare(user, await shareOf(ghostSettled.id), { on: '2026-03-15' })
  await correctMovement(user, ghostRefund.id, { ghost: true })
  const ghostWrittenOff = await spend('16', 300, { ghost: true, refundShares: [owes(friend.id, 50)] })
  await closeShare(user, await shareOf(ghostWrittenOff.id))
  const ghostWindfall = await receive('17', 500, client.id, {
    activityId: freelance.id,
    accrualMonth: '2026-02',
    ghost: true,
  })

  return {
    user,
    checking,
    savings,
    card,
    food,
    freelance,
    shop,
    client,
    gym,
    friendShare,
    ghostShare: await shareOf(ghostSettled.id),
    movements: {
      groceries,
      hosting,
      open,
      settled,
      settledRefund,
      writtenOff,
      writtenOffRefund,
      saved,
      mission,
      occurrence,
      forGym,
      invoicePaid,
      ghostOpen,
      ghostSettled,
      ghostRefund,
      ghostWrittenOff,
      ghostWindfall,
    },
  }
}

type Ledger = Awaited<ReturnType<typeof ledger>>
type Name = keyof Ledger['movements']

/** What a filter keeps, newest first, and what it adds up to: every row is counted, a ghost is in no sum. */
async function keeps(
  l: Ledger,
  filters: MovementFilters,
  names: Name[],
  sums: { expense?: string; income?: string; transfer?: string },
) {
  const nameOf = new Map(Object.entries(l.movements).map(([name, m]) => [m.id, name]))
  const rows = await listMovements(l.user, filters)
  const label = JSON.stringify(filters)
  assert.deepEqual(
    rows.map((m) => nameOf.get(m.id)),
    names,
    label,
  )
  assert.deepEqual(
    { ...(await selectionTotals(l.user, filters)) },
    { count: String(names.length), expense: '0.00', income: '0.00', transfer: '0.00', ...sums },
    label,
  )
}

test('the filters no interface offers on both sides keep their movements and their totals', async () => {
  const l = await ledger()

  // The occurrences only: money received for the commitment is not one.
  await keeps(l, { commitmentId: l.gym.id }, ['occurrence'], { expense: '32.00' })
  await keeps(l, { cardId: l.card.id }, ['ghostOpen', 'groceries'], { expense: '1.00' })
  // The incomes that say nothing yet of what they are: no refund, no reserve, no invoice.
  await keeps(l, { kind: 'income', unlinked: true }, ['ghostWindfall', 'mission'], { income: '4.00' })
  // What came back of these shares, and of no other.
  await keeps(l, { refundsShareIds: [l.friendShare] }, ['writtenOffRefund'], { income: '2.00' })
  await keeps(l, { refundsShareIds: [l.friendShare, l.ghostShare] }, ['ghostRefund', 'writtenOffRefund'], {
    income: '2.00',
  })
  await keeps(l, { refundsShareIds: [] }, [], {})
})

test('the totals of each state of an advance add up its movements, ghosts counted and in no sum', async () => {
  const l = await ledger()

  await keeps(l, { advances: 'open' }, ['ghostOpen', 'open'], { expense: '4.00' })
  await keeps(l, { advances: 'settled' }, ['ghostSettled', 'settled'], { expense: '8.00' })
  await keeps(l, { advances: 'written_off' }, ['ghostWrittenOff', 'writtenOff'], { expense: '16.00' })
  await keeps(l, { advances: 'refunds' }, ['ghostRefund', 'writtenOffRefund', 'settledRefund'], {
    income: '3.00',
  })
})

test('the totals of each dimension add up its movements, ghosts counted and in no sum', async () => {
  const l = await ledger()

  await keeps(
    l,
    { kind: 'expense' },
    [
      'ghostWrittenOff',
      'ghostSettled',
      'ghostOpen',
      'occurrence',
      'writtenOff',
      'settled',
      'open',
      'hosting',
      'groceries',
    ],
    { expense: '63.00' },
  )
  await keeps(
    l,
    { kind: 'income' },
    ['ghostWindfall', 'ghostRefund', 'invoicePaid', 'forGym', 'mission', 'writtenOffRefund', 'settledRefund'],
    { income: '31.00' },
  )
  await keeps(l, { kind: 'transfer' }, ['saved'], { transfer: '64.00' })
  await keeps(l, { accountId: l.savings.id }, ['saved', 'writtenOffRefund', 'writtenOff'], {
    expense: '16.00',
    income: '2.00',
    transfer: '64.00',
  })
  await keeps(l, { actorId: l.client.id }, ['ghostWindfall', 'invoicePaid', 'mission'], { income: '20.00' })
  await keeps(l, { categoryId: l.food.id }, ['ghostOpen', 'settled', 'open', 'groceries'], {
    expense: '13.00',
  })
  // Neither the transfer, nor the refunds, nor what was received for the gym.
  await keeps(
    l,
    { categoryId: null },
    [
      'ghostWindfall',
      'ghostWrittenOff',
      'ghostSettled',
      'invoicePaid',
      'occurrence',
      'mission',
      'writtenOff',
      'hosting',
    ],
    { expense: '50.00', income: '20.00' },
  )
  await keeps(l, { activityId: l.freelance.id }, ['ghostWindfall', 'invoicePaid', 'mission', 'hosting'], {
    expense: '2.00',
    income: '20.00',
  })
  await keeps(
    l,
    { activityId: null },
    [
      'ghostWrittenOff',
      'ghostRefund',
      'ghostSettled',
      'ghostOpen',
      'forGym',
      'occurrence',
      'saved',
      'writtenOffRefund',
      'writtenOff',
      'settledRefund',
      'settled',
      'open',
      'groceries',
    ],
    { expense: '61.00', income: '11.00', transfer: '64.00' },
  )
})

test('the totals of a search, a window and filters together add up the same movements as the list', async () => {
  const l = await ledger()

  await keeps(l, { search: 'client' }, ['ghostWindfall', 'invoicePaid', 'mission'], { income: '20.00' })
  const month = { from: '2026-02-01', to: '2026-02-28' }
  await keeps(l, { ...month, reading: 'accrual' }, ['ghostWindfall', 'mission'], { income: '4.00' })
  await keeps(l, { ...month, reading: 'cash' }, [], {})
  await keeps(l, { from: '2026-03-13', to: '2026-03-14' }, ['ghostSettled', 'ghostOpen'], {})
  await keeps(l, { categoryId: l.food.id, advances: 'open', search: 'shop' }, ['ghostOpen', 'open'], {
    expense: '4.00',
  })
  // The list is cut, its totals say what the whole selection holds.
  const cut = { categoryId: l.food.id, limit: 1 }
  assert.equal((await listMovements(l.user, cut)).length, 1)
  assert.equal((await selectionTotals(l.user, cut)).count, '4')
})

/** Expenses at one place, in the order they are declared; answers what a filter lists of them, by note. */
async function declaredInOrder(expenses: Pick<DeclareMovementInput, 'happenedOn' | 'amount' | 'note'>[]) {
  const user = await seedUser()
  const checking = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const shop = await createActor(user, { name: 'Shop' })
  const declare = (
    more: Pick<DeclareMovementInput, 'happenedOn' | 'amount'> & Partial<DeclareMovementInput>,
  ) => declareMovement(user, { sourceAccountId: checking.id, targetActorId: shop.id, ...more })
  for (const expense of expenses) await declare(expense)
  const listed = async (filters: MovementFilters) => (await listMovements(user, filters)).map((m) => m.note)
  return { user, declare, listed }
}

test('the most recent is the last that happened, not the last declared, which only settles a same day', async () => {
  const { listed } = await declaredInOrder([
    { happenedOn: '2026-05-07', amount: 20, note: 'may' },
    { happenedOn: '2026-03-04', amount: 20, note: 'march, declared late' },
    { happenedOn: '2026-05-07', amount: 20, note: 'may, declared last' },
  ])

  const newestFirst = ['may, declared last', 'may', 'march, declared late']
  assert.deepEqual(await listed({}), newestFirst)
  assert.deepEqual(await listed({ sort: { field: 'date', direction: 'asc' } }), [
    'march, declared late',
    'may, declared last',
    'may',
  ])
  // At the same amount, the same order both ways.
  assert.deepEqual(await listed({ sort: { field: 'amount', direction: 'desc' } }), newestFirst)
  assert.deepEqual(await listed({ sort: { field: 'amount', direction: 'asc' } }), newestFirst)
})

test('a number finds the amounts it starts, in euros or in the currency paid, and not the next euro', async () => {
  const { user, declare, listed } = await declaredInOrder([
    { happenedOn: '2026-05-01', amount: 86, note: 'from' },
    { happenedOn: '2026-05-02', amount: 86.99, note: 'last cent' },
    { happenedOn: '2026-05-03', amount: 87, note: 'next euro' },
  ])
  const abroad = { currency: 'USD', eurAmount: 79 }
  await declare({ ...abroad, happenedOn: '2026-05-04', amount: 86, note: 'dollars' })
  await declare({ ...abroad, happenedOn: '2026-05-05', amount: 87, note: 'next dollar' })

  assert.deepEqual(await listed({ search: '86' }), ['dollars', 'last cent', 'from'])
  // What the bank debited is what adds up.
  assert.equal((await selectionTotals(user, { search: '86' })).expense, '251.99')
  assert.deepEqual(await listed({ search: '79' }), ['next dollar', 'dollars'])
})
