import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeShare } from '@abacus/core/services/advances'
import { createActivity } from '@abacus/core/services/catalog'
import { confirmNextOccurrence, createSubscription } from '@abacus/core/services/commitments'
import { declareInvoice } from '@abacus/core/services/invoices'
import { refundShare } from '@abacus/core/services/movements'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  correctMovement,
  createAccount,
  createActor,
  createCard,
  createCategory,
  declareMovement,
  movements,
  Refusal,
  type RefusalCode,
} from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let me: Context
let other: Context

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  me = await contextFor('first')
  other = await contextFor('second')
})
after(async () => {
  await empty()
  await closeDb()
})

type Declared = Parameters<typeof declareMovement>[1]
type Filters = Parameters<typeof movements>[1]

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const eur = (amount: string) => ({ amount, currency: 'EUR' })
const declared = async (person: Context, input: Declared) => (await declareMovement(person, input)).movement

/** The shares of an expense, as the list gives them. */
const sharesOf = async (person: Context, id: string) =>
  (await movements(person, { ids: [id] })).movements[0]?.shares ?? assert.fail('not listed')
const shareOf = async (person: Context, id: string) => (await sharesOf(person, id))[0]?.id ?? assert.fail()

/**
 * A ledger where every filter has something to keep, something to leave out,
 * and a ghost among what it keeps. Inside a kind each amount that counts is
 * twice the one before, so a sum says which movements it added up; the ghosts
 * are the hundreds.
 */
async function ledger(person = me) {
  const { userId } = person
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const savings = await createAccount(person, { name: 'Savings', behavior: 'savings' })
  const card = await createCard(person, {
    name: 'Visa',
    accountId: checking.id,
    expiryMonth: '2030-01',
    debitMode: 'immediate',
  })
  const food = await createCategory(person, { name: 'Food' })
  const freelance = await createActivity(userId, {
    name: 'Freelance',
    kind: 'business',
    startedOn: '2026-01-01',
  })
  const shop = await createActor(person, { name: 'Shop' })
  const host = await createActor(person, { name: 'Host' })
  const client = await createActor(person, { name: 'Client' })
  const friend = await createActor(person, { name: 'Friend' })
  const parent = await createActor(person, { name: 'Parent' })

  const spend = (day: string, amount: number, more: Partial<Declared> = {}, accountId = checking.id) =>
    declared(person, {
      happenedOn: `2026-03-${day}`,
      amount: String(amount),
      sourceAccountId: accountId,
      targetActor: { id: shop.id },
      ...more,
    })
  const receive = (day: string, amount: number, from: string, more: Partial<Declared> = {}) =>
    declared(person, {
      happenedOn: `2026-03-${day}`,
      amount: String(amount),
      sourceActor: { id: from },
      targetAccountId: checking.id,
      ...more,
    })
  const owes = (debtor: { id: string }, amount: number) => ({
    debtor: { id: debtor.id },
    amount: String(amount),
  })

  const groceries = await spend('01', 1, { categoryId: food.id, cardId: card.id })
  const hosting = await spend('02', 2, { targetActor: { id: host.id }, activityId: freelance.id })
  const open = await spend('03', 4, { categoryId: food.id, refundShares: [owes(friend, 4)] })
  const settled = await spend('04', 8, { categoryId: food.id, refundShares: [owes(friend, 1)] })
  const settledRefund = await refundShare(userId, await shareOf(person, settled.id), { on: '2026-03-05' })
  // Two debtors: one paid back, the other never will.
  const writtenOff = await spend('06', 16, { refundShares: [owes(friend, 2), owes(parent, 3)] }, savings.id)
  const shares = await sharesOf(person, writtenOff.id)
  const owedBy = (debtor: { id: string }) =>
    shares.find((s) => s.debtorActorId === debtor.id)?.id ?? assert.fail('owes nothing')
  const friendShare = owedBy(friend)
  const writtenOffRefund = await refundShare(userId, friendShare, { on: '2026-03-07' })
  await closeShare(userId, owedBy(parent))

  const saved = await declared(person, {
    happenedOn: '2026-03-08',
    amount: '64',
    sourceAccountId: checking.id,
    targetAccountId: savings.id,
  })
  // Paid in March, about February.
  const mission = await receive('09', 4, client.id, { activityId: freelance.id, accrualMonth: '2026-02' })

  const gym = await createSubscription(userId, {
    label: 'Gym membership',
    actorId: host.id,
    accountId: checking.id,
    amount: 32,
    periodUnit: 'month',
    firstDueOn: '2026-03-10',
  })
  const occurrence = (await confirmNextOccurrence(userId, gym.id)).movement
  const forGym = await receive('11', 8, parent.id, { reservesCommitmentId: gym.id })
  const invoice = await declareInvoice(userId, {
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
    refundShares: [owes(friend, 100)],
  })
  const ghostSettled = await spend('14', 200, { ghost: true, refundShares: [owes(friend, 100)] })
  const ghostShare = await shareOf(person, ghostSettled.id)
  const ghostRefund = await refundShare(userId, ghostShare, { on: '2026-03-15' })
  await correctMovement(person, { id: ghostRefund.id, ghost: true })
  const ghostWrittenOff = await spend('16', 300, { ghost: true, refundShares: [owes(friend, 50)] })
  await closeShare(userId, await shareOf(person, ghostWrittenOff.id))
  const ghostWindfall = await receive('17', 500, client.id, {
    activityId: freelance.id,
    accrualMonth: '2026-02',
    ghost: true,
  })

  return {
    ...{ person, checking, savings, card, food, freelance, shop, client, friend, gym },
    ...{ friendShare, ghostShare },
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

const namesIn = (l: Ledger, listed: { id: string }[]) => {
  const nameOf = new Map(Object.entries(l.movements).map(([name, { id }]) => [id, name]))
  return listed.map(({ id }) => nameOf.get(id))
}

/** What a filter keeps, newest first, and what it adds up to: every row is counted, a ghost is in no sum. */
async function keeps(
  l: Ledger,
  filters: Filters,
  names: Name[],
  sums: { expense?: string; income?: string; transfer?: string },
) {
  const { expense = '0.00', income = '0.00', transfer = '0.00' } = sums
  const answer = await movements(l.person, { ...filters, totals: true })
  assert.deepEqual(
    { names: namesIn(l, answer.movements), totals: answer.totals, next: answer.next },
    {
      names,
      totals: { count: names.length, expense: eur(expense), income: eur(income), transfer: eur(transfer) },
      next: null,
    },
    JSON.stringify(filters),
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
  const cut = await movements(l.person, { categoryId: l.food.id, limit: 1, totals: true })
  assert.deepEqual([cut.movements.length, cut.totals?.count], [1, 4])
})

test('a movement says what it is tied to, what came back of it, and what it pays back', async () => {
  const l = await ledger()
  const read = async (name: Name) =>
    (await movements(me, { ids: [l.movements[name].id] })).movements[0] ?? assert.fail(name)

  const { shares, ...writtenOff } = await read('writtenOff')
  assert.deepEqual(writtenOff, {
    id: l.movements.writtenOff.id,
    kind: 'expense',
    happenedOn: '2026-03-06',
    purchasedOn: null,
    awaitingDebit: false,
    amount: eur('16.00'),
    original: null,
    vat: null,
    sourceAccountId: l.savings.id,
    sourceActorId: null,
    targetAccountId: null,
    targetActorId: l.shop.id,
    categoryId: null,
    cardId: null,
    note: null,
    accrualMonth: null,
    ghost: false,
    activityId: null,
    invoiceId: null,
    commitmentId: null,
    reservesCommitmentId: null,
    refundsShareId: null,
    balanceCheckId: null,
    claimState: 'written_off',
    refunded: eur('2.00'),
    lastRefundedOn: '2026-03-07',
    drawn: null,
    refundsMovementId: null,
    refundsCommitmentId: null,
  })
  assert.deepEqual(
    shares.map(({ id, debtorActorId, ...share }) => share),
    [
      { amount: eur('2.00'), refunded: eur('2.00'), state: 'settled', lastRefundedOn: '2026-03-07' },
      { amount: eur('3.00'), refunded: eur('0.00'), state: 'written_off', lastRefundedOn: null },
    ],
  )
  assert.deepEqual([shares[0]?.id, shares[0]?.debtorActorId], [l.friendShare, l.friend.id])

  const open = await read('open')
  assert.deepEqual([open.claimState, open.refunded, open.lastRefundedOn], ['open', eur('0.00'), null])
  assert.equal((await read('settled')).claimState, 'settled')

  const refund = await read('writtenOffRefund')
  assert.deepEqual(
    [refund.refundsShareId, refund.refundsMovementId, refund.claimState, refund.refunded, refund.shares],
    [l.friendShare, writtenOff.id, null, null, []],
  )
  const mission = await read('mission')
  assert.deepEqual([mission.accrualMonth, mission.activityId], ['2026-02', l.freelance.id])
  assert.equal((await read('occurrence')).commitmentId, l.gym.id)
  assert.equal((await read('forGym')).reservesCommitmentId, l.gym.id)

  // Received before it is due, the money pays the next occurrence.
  const { movement: next } = await confirmNextOccurrence(me.userId, l.gym.id)
  const [drawing] = (await movements(me, { ids: [next.id] })).movements
  assert.deepEqual(drawing?.drawn, eur('8.00'))
})

test('a page at a time gives the whole selection, in its order, whatever filters and sorts it', async () => {
  const l = await ledger()
  for (const filters of [
    {},
    { activityId: null },
    { categoryId: null, unlinked: true },
    { advances: 'written_off' as const, search: 'shop' },
  ])
    for (const field of ['date', 'amount', 'category'] as const) {
      const sorted: Filters = { ...filters, sort: { field, direction: 'asc' } }
      const whole = await movements(me, { ...sorted, totals: true })
      assert.equal(whole.next, null)
      const paged: { id: string }[] = []
      let after: string | null = null
      do {
        const page = await movements(me, { ...sorted, limit: 2, totals: true, ...(after && { after }) })
        assert.deepEqual(page.totals, whole.totals)
        assert.ok(page.movements.length > 0, 'an empty page')
        paged.push(...page.movements)
        after = page.next
      } while (after)
      assert.deepEqual(namesIn(l, paged), namesIn(l, whole.movements), JSON.stringify(sorted))
    }
})

test('a hundred at a time, most recent first, and no totals unless told otherwise', async () => {
  const checking = await createAccount(me, { name: 'Checking', behavior: 'payment' })
  const shop = await createActor(me, { name: 'Shop' })
  await db()`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id)
    select 'first', date '2025-12-31' + n, n, ${checking.id}, ${shop.id} from generate_series(1, 101) n
  `
  const first = await movements(me, {})
  const ranks = first.movements.map(({ amount }) => Number(amount.amount))
  assert.deepEqual([ranks.length, ranks[0], ranks.at(-1), first.totals], [100, 101, 2, null])
  const last = await movements(me, { after: first.next ?? assert.fail('no next') })
  assert.deepEqual([last.movements.map(({ amount }) => amount), last.next], [[eur('1.00')], null])
  assert.equal((await movements(me, { limit: 500 })).movements.length, 101)
})

test('what is dated later than today comes too, unless the window says otherwise', async () => {
  const checking = await createAccount(me, { name: 'Checking', behavior: 'payment' })
  await declareMovement(me, {
    happenedOn: '2090-01-01',
    amount: '10',
    sourceAccountId: checking.id,
    targetActor: { name: 'Shop', create: true },
  })
  assert.equal((await movements(me, {})).movements.length, 1)
  assert.equal((await movements(me, { to: me.today })).movements.length, 0)
})

test('nothing of someone else is listed, counted, or told apart from what does not exist', async () => {
  const l = await ledger()
  const nothing = {
    movements: [],
    next: null,
    totals: { count: 0, expense: eur('0.00'), income: eur('0.00'), transfer: eur('0.00') },
  }
  const missing = '00000000-0000-4000-8000-000000000000'
  for (const [field, id] of [
    ['ids', [l.movements.open.id]],
    ['accountId', l.checking.id],
    ['actorId', l.shop.id],
    ['categoryId', l.food.id],
    ['activityId', l.freelance.id],
    ['commitmentId', l.gym.id],
    ['cardId', l.card.id],
    ['statementId', missing],
    ['refundsShareIds', [l.friendShare]],
  ] as const) {
    assert.deepEqual(await movements(other, { [field]: id, totals: true }), nothing, field)
    const unknown = Array.isArray(id) ? [missing] : missing
    assert.deepEqual(await movements(me, { [field]: unknown, totals: true }), nothing, field)
  }
  assert.deepEqual(await movements(other, { activityId: null, categoryId: null, totals: true }), nothing)

  // The place of someone else in their list is only a place in one's own.
  const mine = await movements(me, { limit: 1 })
  assert.deepEqual(await movements(other, { after: mine.next ?? assert.fail('no next') }), {
    ...nothing,
    totals: null,
  })
})

test('a list sorted on names goes on after any name the database holds, however long', async () => {
  const account = await createAccount(me, { name: 'Checking', behavior: 'payment' })
  const category = await createCategory(me, { name: 'Food' })
  const shop = await createActor(me, { name: 'Shop' })
  const spent: string[] = []
  for (const amount of ['3', '2', '1'])
    spent.push(
      (
        await declared(me, {
          happenedOn: '2026-03-01',
          amount,
          sourceAccountId: account.id,
          targetActor: { id: shop.id },
          categoryId: category.id,
        })
      ).id,
    )
  // Written straight in the tables, as names were before they had a length.
  // The last one is as long as the unique index on them takes, in the letter
  // that is the heaviest beside its lower case, which is what is indexed.
  for (const name of ['é'.repeat(400), '東'.repeat(1000), '\u212a'.repeat(230_000)]) {
    for (const table of ['account', 'actor', 'category'])
      await db()`update ${db()(`ledger.${table}`)} set name = ${name} where user_id = ${me.userId}`
    for (const field of ['counterparty', 'account', 'category'] as const) {
      const sort = { field, direction: 'asc' as const }
      const first = await movements(me, { sort, limit: 2 })
      const rest = await movements(me, { sort, limit: 2, after: first.next ?? assert.fail('no next') })
      assert.deepEqual(
        [...first.movements, ...rest.movements].map(({ id }) => id),
        spent.toReversed(),
        `${field}, ${name.length} characters`,
      )
    }
  }
})

test('bad_cursor: a place this list never gave, or gave for another order', async () => {
  await ledger()
  const { next } = await movements(me, { limit: 1 })
  assert.ok(next)
  for (const after of [
    '',
    'yesterday',
    '\0',
    next.slice(1),
    `${next}x`,
    'x'.repeat(1001),
    'x'.repeat(2 ** 20 + 1),
  ])
    await assert.rejects(movements(me, { after }), refusal('bad_cursor'), after.slice(0, 80))
  await assert.rejects(
    movements(me, { after: next, sort: { field: 'amount', direction: 'desc' } }),
    refusal('bad_cursor'),
  )
})

test('a filter of another shape, a page of another size and a day that is none are refused', async () => {
  const ids = (count: number) => Array<string>(count).fill('00000000-0000-4000-8000-000000000000')
  for (const input of [
    { limit: 0 },
    { limit: 501 },
    { ids: ids(501) },
    { refundsShareIds: ids(501) },
    { search: 'x'.repeat(1001) },
    { search: '\0' },
    { accountId: 'checking' },
  ])
    await assert.rejects(movements(me, input), refusal('invalid_input'), JSON.stringify(input).slice(0, 80))
  await assert.rejects(movements(me, { from: '2026-02-31' }), refusal('bad_day'))
})

test('the movements are read in the same number of queries however many there are', async () => {
  const checking = await createAccount(me, { name: 'Checking', behavior: 'payment' })
  const shop = await createActor(me, { name: 'Shop' })
  const friend = await createActor(me, { name: 'Friend' })
  await assertSameQueryCount(
    () => movements(me, { advances: 'open', categoryId: null, totals: true, limit: 500 }),
    async (from, to) => {
      await db()`
        with paid as (
          insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id)
          select 'first', date '2025-12-31' + n, 10, ${checking.id}, ${shop.id}
          from generate_series(${from}::int, ${to}::int) n
          returning id
        )
        insert into advance_share (user_id, movement_id, debtor_actor_id, amount)
        select 'first', id, ${friend.id}, 5 from paid
      `
    },
  )
})
