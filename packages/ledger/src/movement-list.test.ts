import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, inTransaction, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { listMovements, type MovementFilters, selectionTotals } from './movement-list.ts'
import { declareMovement, type MovementInput } from './movements.ts'
import { DEFAULT_MOVEMENT_SORT, MOVEMENT_SORTS, type MovementSort } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'list-owner'
const STRANGER = 'list-stranger'
const USERS = [OWNER, STRANGER]

const day = (raw: string) => raw as CalendarDate
const refused = (error: unknown) => error instanceof Refusal && error.code === 'bad_cursor'

async function emptyLedger(): Promise<void> {
  for (const table of ['movement', 'card', 'category', 'actor_alias', 'actor', 'account'])
    await db()`delete from ledger.${db()(table)} where user_id in ${db()(USERS)}`
}

before(async () => {
  await emptyLedger()
  await db()`delete from auth_user where id in ${db()(USERS)}`
  for (const id of USERS)
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
})
beforeEach(emptyLedger)
after(async () => {
  await emptyLedger()
  await db()`delete from auth_user where id in ${db()(USERS)}`
  await closeDb()
})

async function add(
  table: 'account' | 'actor' | 'category',
  row: Record<string, string>,
  userId = OWNER,
): Promise<string> {
  const [added] = await db()<[{ id: string }]>`
    insert into ledger.${db()(table)} ${db()({ userId, ...row })} returning id
  `
  return added.id
}
const account = (name: string, userId = OWNER) => add('account', { name, behavior: 'payment' }, userId)

const declare = (happenedOn: string, amount: string, more: Partial<MovementInput>, userId = OWNER) =>
  declareMovement(db(), userId, { happenedOn: day(happenedOn), amount, ...more })

async function list(filters: MovementFilters = {}, sort: MovementSort = DEFAULT_MOVEMENT_SORT, limit = 500) {
  return (await listMovements(db(), OWNER, filters, { sort, limit })).movements
}

const SORTS = Object.keys(MOVEMENT_SORTS).flatMap((field) =>
  (['asc', 'desc'] as const).map((direction) => ({ field, direction }) as MovementSort),
)
const nameOf = ({ field, direction }: MovementSort) => `${field} ${direction}`

/*
 * The order, the search and the totals.
 */

/** Three expenses, each with its place, its category and its account. As texts, 250 would come before 30. */
async function threeExpenses() {
  const checking = await account('Checking')
  const savings = await account('Savings')
  const food = await add('category', { name: 'Food' })
  const rent = await add('category', { name: 'Rent' })
  const baker = await add('actor', { name: 'Baker' })
  const landlord = await add('actor', { name: 'Landlord' })
  await declare('2026-03-01', '900', {
    sourceAccountId: checking,
    targetActorId: landlord,
    categoryId: rent,
  })
  await declare('2026-03-10', '30', { sourceAccountId: checking, targetActorId: baker, categoryId: food })
  await declare('2026-03-20', '250', { sourceAccountId: savings, targetActorId: baker, categoryId: food })
}

const amounts = (movements: { amount: string }[]) => movements.map((m) => Number(m.amount))

test('a movement list orders on the column it is asked for, in both directions', async () => {
  await threeExpenses()

  assert.deepEqual(amounts(await list()), [250, 30, 900])
  assert.deepEqual(amounts(await list({}, { field: 'amount', direction: 'desc' })), [900, 250, 30])
  assert.deepEqual(amounts(await list({}, { field: 'amount', direction: 'asc' })), [30, 250, 900])
})

test('the limit cuts the ordered list, not the other way round', async () => {
  await threeExpenses()

  // The whole point of settling the order in SQL: the biggest expense of the
  // selection, not the biggest of the most recent page.
  assert.deepEqual(amounts(await list({}, { field: 'amount', direction: 'desc' }, 1)), [900])
})

test('a movement list orders on the names it displays, not on the ids it stores', async () => {
  await threeExpenses()

  // Baker twice (the recent one first, the tiebreaker being the date), then
  // Landlord.
  assert.deepEqual(amounts(await list({}, { field: 'counterparty', direction: 'asc' })), [250, 30, 900])
  assert.equal(amounts(await list({}, { field: 'category', direction: 'desc' }))[0], 900)
})

test('every word must be found, each in any field, case and accents ignored', async () => {
  const joint = await account('Compte joint')
  const food = await add('category', { name: 'Restaurants', groupLabel: 'Sorties' })
  const resto = await add('actor', { name: 'Le Petit Café' })
  await db()`insert into ledger.actor_alias (user_id, actor_id, alias) values (${OWNER}, ${resto}, 'Chez Momo')`
  const shop = await add('actor', { name: 'Bricoshop' })
  const atResto = { sourceAccountId: joint, targetActorId: resto, categoryId: food }
  const { id: resto86 } = await declare('2025-01-10', '86.4', { ...atResto, note: 'Anniversaire de Léa' })
  const { id: resto12 } = await declare('2026-03-02', '12', atResto)
  const { id: shop186 } = await declare('2026-03-05', '186', {
    sourceAccountId: joint,
    targetActorId: shop,
    note: 'Perceuse 100% neuve',
  })
  const found = async (search: string) => (await list({ search })).map((m) => m.id).sort()

  // A fragment of the counterparty, without its accent.
  assert.deepEqual(await found('cafe'), [resto12, resto86].sort())
  // Two words, two fields: the counterparty and the amount.
  assert.deepEqual(await found('petit 86'), [resto86])
  // The amount alone reads as a prefix of euros: 86 is not 186.
  assert.deepEqual(await found('86'), [resto86])
  assert.deepEqual(await found('86,4'), [resto86])
  assert.deepEqual(await found('86,5'), [])
  // The note, typed with or without its accent.
  assert.deepEqual(await found('lea'), [resto86])
  assert.deepEqual(await found('LÉA'), [resto86])
  // An alias of the counterparty, the category, its group, the account.
  assert.deepEqual(await found('momo 12'), [resto12])
  assert.deepEqual(await found('restaurants'), [resto12, resto86].sort())
  assert.deepEqual(await found('sorties'), [resto12, resto86].sort())
  assert.deepEqual(await found('joint brico'), [shop186])
  // A wildcard typed is a character, not a pattern.
  assert.deepEqual(await found('100%'), [shop186])
  assert.deepEqual(await found('_'), [])
  // A word found nowhere empties the result, whatever the others match.
  assert.deepEqual(await found('cafe introuvable'), [])
})

/** Expenses at one place, in the order they are declared; answers what a filter lists of them, by note. */
async function declaredInOrder(expenses: (Partial<MovementInput> & { on: string; amount: string })[]) {
  const ends = {
    sourceAccountId: await account('Checking'),
    targetActorId: await add('actor', { name: 'Shop' }),
  }
  for (const { on, amount, ...more } of expenses) await declare(on, amount, { ...ends, ...more })
  return async (filters: MovementFilters, sort?: MovementSort) =>
    (await list(filters, sort)).map((m) => m.note)
}

test('the most recent is the last that happened, not the last declared, which only settles a same day', async () => {
  const listed = await declaredInOrder([
    { on: '2026-05-07', amount: '20', note: 'may' },
    { on: '2026-03-04', amount: '20', note: 'march, declared late' },
    { on: '2026-05-07', amount: '20', note: 'may, declared last' },
  ])

  const newestFirst = ['may, declared last', 'may', 'march, declared late']
  assert.deepEqual(await listed({}), newestFirst)
  assert.deepEqual(await listed({}, { field: 'date', direction: 'asc' }), [
    'march, declared late',
    'may, declared last',
    'may',
  ])
  // At the same amount, the same order both ways.
  assert.deepEqual(await listed({}, { field: 'amount', direction: 'desc' }), newestFirst)
  assert.deepEqual(await listed({}, { field: 'amount', direction: 'asc' }), newestFirst)
})

test('a number finds the amounts it starts, in euros or in the currency paid, and not the next euro', async () => {
  const abroad = { currency: 'USD', eurAmount: '79' }
  const listed = await declaredInOrder([
    { on: '2026-05-01', amount: '86', note: 'from' },
    { on: '2026-05-02', amount: '86.99', note: 'last cent' },
    { on: '2026-05-03', amount: '87', note: 'next euro' },
    { ...abroad, on: '2026-05-04', amount: '86', note: 'dollars' },
    { ...abroad, on: '2026-05-05', amount: '87', note: 'next dollar' },
  ])

  assert.deepEqual(await listed({ search: '86' }), ['dollars', 'last cent', 'from'])
  // What the bank debited is what adds up.
  assert.equal((await selectionTotals(db(), OWNER, { search: '86' })).expense, '251.99')
  assert.deepEqual(await listed({ search: '79' }), ['next dollar', 'dollars'])
})

test('the movement list still shows a ghost, its totals no longer count it', async () => {
  const checking = await account('Checking')
  const insurer = await add('actor', { name: 'Insurer' })
  const shop = await add('actor', { name: 'Shop' })
  await declare('2026-08-10', '40', { sourceAccountId: checking, targetActorId: shop })
  await declare('2026-08-12', '3200', { sourceActorId: insurer, targetAccountId: checking, ghost: true })

  const august = { from: day('2026-08-01'), to: day('2026-08-31') }
  assert.equal((await list(august)).length, 2)
  // The count says how many rows the list holds; the sums answer what the
  // Analyse screen answers for the same window.
  assert.deepEqual(
    { ...(await selectionTotals(db(), OWNER, august)) },
    { count: 2, expense: '40.00', income: '0.00', transfer: '0.00' },
  )
})

/*
 * The filters: what each keeps, and that the totals keep the same.
 */

test('each filter keeps its movements, and the totals add up the same ones', async () => {
  const checking = await account('Checking')
  const savings = await account('Savings')
  const food = await add('category', { name: 'Food' })
  const shop = await add('actor', { name: 'Shop' })
  const client = await add('actor', { name: 'Client' })
  const [card] = await db()<[{ id: string }]>`
    insert into ledger.card (user_id, name, account_id, expiry_month, debit_mode,
                             statement_day, statement_shift, debit_day, debit_shift)
    values (${OWNER}, 'Visa', ${checking}, '2030-01-01', 'deferred', 25, 'none', 4, 'none') returning id
  `
  const spent = { sourceAccountId: checking, targetActorId: shop }
  const groceries = await declare('2026-03-02', '1', { ...spent, categoryId: food })
  const lunch = await declare('2026-03-03', '2', spent)
  const bought = await declare('2026-03-20', '4', { ...spent, cardId: card.id })
  const saved = await declare('2026-03-05', '8', { sourceAccountId: checking, targetAccountId: savings })
  const fee = await declare('2026-03-06', '16', {
    sourceActorId: client,
    targetAccountId: savings,
    accrualMonth: '2026-02',
  })
  const names = new Map(
    Object.entries({ groceries, lunch, bought, saved, fee }).map(([name, { id }]) => [id, name]),
  )
  const keeps = async (filters: MovementFilters, kept: string[], sums: Partial<Record<string, string>>) => {
    assert.deepEqual(
      (await list(filters)).map((m) => names.get(m.id)),
      kept,
      JSON.stringify(filters),
    )
    assert.deepEqual(
      { ...(await selectionTotals(db(), OWNER, filters)) },
      { count: kept.length, expense: '0.00', income: '0.00', transfer: '0.00', ...sums },
      JSON.stringify(filters),
    )
  }

  // Dated on the debit of its statement, in April.
  await keeps({}, ['bought', 'fee', 'saved', 'lunch', 'groceries'], {
    expense: '7.00',
    income: '16.00',
    transfer: '8.00',
  })
  await keeps({ kind: 'expense' }, ['bought', 'lunch', 'groceries'], { expense: '7.00' })
  await keeps({ kind: 'income' }, ['fee'], { income: '16.00' })
  await keeps({ kind: 'transfer' }, ['saved'], { transfer: '8.00' })
  await keeps({ accountId: savings }, ['fee', 'saved'], { income: '16.00', transfer: '8.00' })
  await keeps({ actorId: client }, ['fee'], { income: '16.00' })
  await keeps({ categoryId: food }, ['groceries'], { expense: '1.00' })
  // A transfer never carries a category: it is not missing one.
  await keeps({ categoryId: null }, ['bought', 'fee', 'lunch'], { expense: '6.00', income: '16.00' })
  await keeps({ cardId: card.id }, ['bought'], { expense: '4.00' })
  await keeps({ statementId: bought.cardStatementId ?? '' }, ['bought'], { expense: '4.00' })
  await keeps({ ids: [fee.id, lunch.id] }, ['fee', 'lunch'], { expense: '2.00', income: '16.00' })
  await keeps({ among: [fee.id, lunch.id], kind: 'expense' }, ['lunch'], { expense: '2.00' })
  await keeps({ among: [] }, [], {})
  await keeps({ except: [fee.id, bought.id] }, ['saved', 'lunch', 'groceries'], {
    expense: '3.00',
    transfer: '8.00',
  })
  await keeps({ except: [], kind: 'income' }, ['fee'], { income: '16.00' })
  // Both ends of a window belong to it.
  await keeps({ from: day('2026-03-03'), to: day('2026-03-05') }, ['saved', 'lunch'], {
    expense: '2.00',
    transfer: '8.00',
  })
  // By the month it is about: that of the purchase, and that a movement was attached to.
  const middle = { from: day('2026-02-10'), to: day('2026-02-11') }
  await keeps({ ...middle, reading: 'accrual' }, ['fee'], { income: '16.00' })
  await keeps({ ...middle, reading: 'cash' }, [], {})
  await keeps({ from: day('2026-03-31'), reading: 'accrual' }, ['bought', 'saved', 'lunch', 'groceries'], {
    expense: '7.00',
    transfer: '8.00',
  })
})

test('nothing of someone else is listed, whichever way it is asked for', async () => {
  const theirs = await account('Theirs', STRANGER)
  const actor = await add('actor', { name: 'Shop' }, STRANGER)
  const { id } = await declare('2026-03-01', '5', { sourceAccountId: theirs, targetActorId: actor }, STRANGER)

  for (const filters of [{}, { ids: [id] }, { among: [id] }, { accountId: theirs }, { actorId: actor }]) {
    assert.deepEqual(await list(filters), [])
    assert.equal((await selectionTotals(db(), OWNER, filters)).count, 0)
  }
})

/*
 * The pages.
 */

/**
 * Sixty movements that tie on everything they are sorted by: few names, few
 * amounts, few days, some without a category, some transfers, which no account
 * names. All but a few are recorded at the same instant, and those a
 * microsecond apart.
 */
async function manyTies(userId = OWNER): Promise<void> {
  const accounts = [await account('Checking', userId), await account('Écureuil', userId)]
  const actors = []
  for (const name of ['Baker', 'baker 2', 'Élan', 'Zoo']) actors.push(await add('actor', { name }, userId))
  const categories = [
    await add('category', { name: 'Food' }, userId),
    await add('category', { name: 'Été' }, userId),
  ]
  await db()`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_account_id,
                                 source_actor_id, target_actor_id, category_id, created_at)
    select ${userId}, date '2026-03-01' + n % 4, 10 + n % 3,
           case when n % 5 < 3 then (${accounts}::uuid[])[1 + n % 2] end,
           case when n % 5 = 0 then (${accounts}::uuid[])[2 - n % 2]
                when n % 5 > 2 then (${accounts}::uuid[])[1 + n % 2] end,
           case when n % 5 > 2 then (${actors}::uuid[])[1 + n % 4] end,
           case when n % 5 in (1, 2) then (${actors}::uuid[])[1 + n % 4] end,
           case when n % 5 <> 0 then (${categories}::uuid[])[1 + n % 3] end,
           timestamptz '2026-03-10 12:00:00.123456+00' + greatest(n - 50, 0) * interval '1 microsecond'
    from generate_series(1, 60) n
  `
}

/** Everything a sort lists, read `limit` at a time. */
async function pageByPage(sort: MovementSort, limit: number, after?: string): Promise<string[]> {
  const read: string[] = []
  let next: string | null = after ?? null
  do {
    const page = await listMovements(db(), OWNER, {}, { sort, limit, ...(next && { after: next }) })
    assert.ok(page.movements.length <= limit)
    read.push(...page.movements.map(({ id }) => id))
    next = page.next
    assert.ok(read.length <= 500, `${nameOf(sort)} never ends`)
  } while (next)
  return read
}

test('read page by page, a list is the one read whole, on every sort, both ways, ties and unknowns included', async () => {
  await manyTies()
  for (const sort of SORTS) {
    const whole = (await list({}, sort)).map(({ id }) => id)
    assert.equal(whole.length, 60)
    for (const limit of [1, 7]) assert.deepEqual(await pageByPage(sort, limit), whole, nameOf(sort))
  }
})

test('what no name tells comes last both ways, and the most recent first among equals', async () => {
  await manyTies()
  for (const direction of ['asc', 'desc'] as const) {
    const byAccount = await list({}, { field: 'account', direction })
    assert.deepEqual(
      byAccount.slice(-12).map(({ kind }) => kind),
      Array(12).fill('transfer'),
    )
    const byCategory = await list({}, { field: 'category', direction })
    const without = byCategory.filter(({ categoryId }) => categoryId === null).length
    assert.ok(without > 12)
    assert.ok(byCategory.slice(-without).every(({ categoryId }) => categoryId === null))
    const days = byCategory.slice(-without).map(({ happenedOn }) => happenedOn)
    assert.deepEqual(days, days.toSorted().reverse())
  }
})

test('a last page says so, a full one included, and an empty list has no other', async () => {
  const next = async (limit: number) =>
    (await listMovements(db(), OWNER, {}, { sort: DEFAULT_MOVEMENT_SORT, limit })).next
  assert.equal(await next(3), null)
  await threeExpenses()
  assert.equal(await next(3), null)
  assert.equal(typeof (await next(2)), 'string')
})

/** Records a movement that ties with another one on every sort: the more recent, it comes right before it. */
async function twinOf(id: string): Promise<string> {
  const [twin] = await db()<[{ id: string }]>`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_account_id,
                                 source_actor_id, target_actor_id, category_id)
    select user_id, happened_on, amount, source_account_id, target_account_id,
           source_actor_id, target_actor_id, category_id
    from ledger.movement where id = ${id} returning id
  `
  return twin.id
}

test('a movement added before, within or after the page read repeats none and hides none', async () => {
  for (const sort of SORTS) {
    await emptyLedger()
    await manyTies()
    const whole = (await list({}, sort)).map(({ id }) => id)
    const first = await listMovements(db(), OWNER, {}, { sort, limit: 20 })
    assert.deepEqual(
      first.movements.map(({ id }) => id),
      whole.slice(0, 20),
    )

    for (const at of [0, 10, 19]) await twinOf(whole[at]!)
    assert.deepEqual(await pageByPage(sort, 20, first.next!), whole.slice(20), nameOf(sort))

    const last = whole[59]!
    const added = await twinOf(last)
    const rest = await pageByPage(sort, 20, first.next!)
    assert.deepEqual(
      rest.filter((id) => id !== added),
      whole.slice(20),
      nameOf(sort),
    )
    assert.ok(rest.includes(added), nameOf(sort))
  }
})

test('the movement a page stopped at may go: the next one still follows', async () => {
  await manyTies()
  const whole = (await list()).map(({ id }) => id)
  const { next } = await listMovements(db(), OWNER, {}, { sort: DEFAULT_MOVEMENT_SORT, limit: 20 })
  await db()`delete from ledger.movement where id = ${whole[19]!}`
  assert.deepEqual(await pageByPage(DEFAULT_MOVEMENT_SORT, 20, next!), whole.slice(20))
})

test('the cursor of someone else gives a place in one’s own list, and none of their movements', async () => {
  await manyTies()
  await manyTies(STRANGER)
  const own = new Set((await list()).map(({ id }) => id))
  for (const sort of SORTS) {
    const { next } = await listMovements(db(), STRANGER, {}, { sort, limit: 5 })
    const read = await pageByPage(sort, 50, next!)
    assert.ok(read.length > 0 && read.every((id) => own.has(id)), nameOf(sort))
  }
})

test('bad_cursor: what no page gave, or gave for another order', async () => {
  await manyTies()
  const { next } = await listMovements(db(), OWNER, {}, { sort: DEFAULT_MOVEMENT_SORT, limit: 5 })
  const read = (sort: MovementSort, after: string) =>
    listMovements(db(), OWNER, {}, { sort, limit: 5, after })
  await assert.rejects(read(DEFAULT_MOVEMENT_SORT, 'x'), refused)
  await assert.rejects(read(DEFAULT_MOVEMENT_SORT, next!.slice(0, -1)), refused)
  await assert.rejects(read({ field: 'date', direction: 'asc' }, next!), refused)
  await assert.rejects(read({ field: 'amount', direction: 'desc' }, next!), refused)
})

test('movements declared in one transaction share their instant, and still page one after the other', async () => {
  const checking = await account('Checking')
  const shop = await add('actor', { name: 'Shop' })
  await inTransaction(async (tx) => {
    for (let n = 0; n < 5; n++)
      await declareMovement(tx, OWNER, {
        happenedOn: day('2026-03-01'),
        amount: '3',
        sourceAccountId: checking,
        targetActorId: shop,
      })
  })
  for (const sort of SORTS) assert.equal(new Set(await pageByPage(sort, 1)).size, 5, nameOf(sort))
})
