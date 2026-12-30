import assert from 'node:assert/strict'
import { after, beforeEach, type TestContext, test } from 'node:test'
import { closeAccount, createAccount, listAccounts } from '@abacus/core/services/accounts'
import { createCard } from '@abacus/core/services/cards'
import { listMovements } from '@abacus/core/services/movements'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  correctMovement,
  createActor,
  declareMovement,
  listActors,
  Refusal,
  type RefusalCode,
} from '../index.ts'

/*
 * What a movement paid in a foreign currency is worth, declared then corrected:
 * the rate of which day, read when, and what becomes of it.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
    // The rates belong to nobody, and stay once read.
    await tx`delete from market.instrument where kind = 'currency'`
  })

let person: Context
let userId: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
  userId = person.userId
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

interface Close {
  quotedOn: string
  price: number
}

/** The source answers with these closes from now on; gives the pairs it was asked for. */
function quoting(t: TestContext, closes: Close[], whileAsked: () => unknown = () => {}): string[] {
  const asked: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? ''))
    await whileAsked()
    const result = {
      meta: { currency: 'EUR' },
      timestamp: closes.map(({ quotedOn }) => Date.parse(`${quotedOn}T12:00:00Z`) / 1000),
      indicators: { adjclose: [{ adjclose: closes.map(({ price }) => price) }] },
    }
    return Response.json({ chart: { result: [result], error: null } })
  })
  return asked
}

const ON_THE_2ND = [{ quotedOn: '2026-01-02', price: 0.9 }]

/** An expense of 99 dollars on January 2nd, and what it is declared with. */
async function inDollars() {
  const checking = await createAccount({ userId, name: 'Checking', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  const expense = {
    happenedOn: '2026-01-02',
    amount: '99',
    currency: 'USD',
    sourceAccountId: checking.id,
    targetActor: { id: shop.id },
  }
  return { checking, shop, expense }
}

/** Declares, and gives the movement alone. */
const declared = async (input: Parameters<typeof declareMovement>[1]) =>
  (await declareMovement(person, input)).movement

/** Corrects, and gives the movement alone. */
const corrected = async (id: string, input: Omit<Parameters<typeof correctMovement>[1], 'id'>) =>
  (await correctMovement(person, { id, ...input })).movement

const usd = (amount: string) => ({ amount, currency: 'USD' })
const eur = (amount: string) => ({ amount, currency: 'EUR' })

test('declares an expense in USD: EUR counter-value at the day rate, original kept', async (t) => {
  const { checking, expense } = await inDollars()
  const asked = quoting(t, ON_THE_2ND)

  const movement = await declared({ ...expense, currency: 'usd' })
  assert.deepEqual(movement.amount, eur('89.10'))
  assert.deepEqual(movement.original, usd('99.00'))
  assert.deepEqual(asked, ['USDEUR=X'])

  // The pair is one shared instrument, and balances stay plain EUR sums.
  const [pair] = await db()<{ kind: string }[]>`
    select kind from market.instrument where price_source_ref = 'USDEUR=X'
  `
  assert.equal(pair?.kind, 'currency')
  const account = (await listAccounts(userId)).find(({ id }) => id === checking.id)
  assert.equal(account?.balance, '-89.10')
})

test('a non-trading day reads the last close before it, without refetching', async (t) => {
  const { expense } = await inDollars()
  const asked = quoting(t, ON_THE_2ND)

  await declareMovement(person, { ...expense, amount: '10' })
  // Sunday the 4th: Friday's close serves, from the stored history.
  const weekend = await declared({ ...expense, amount: '10', happenedOn: '2026-01-04' })

  assert.deepEqual(weekend.amount, eur('9.00'))
  assert.deepEqual(asked, ['USDEUR=X'])
})

test('the euros the bank moved win over the computed rate, without any fetch', async (t) => {
  const { expense } = await inDollars()
  const asked = quoting(t, ON_THE_2ND)

  const movement = await declared({ ...expense, eurAmount: '91.35' })
  assert.deepEqual(movement.amount, eur('91.35'))
  assert.deepEqual(movement.original, usd('99.00'))
  assert.deepEqual(asked, [])
})

test('refuses a foreign transfer, a needless eurAmount and an unknown rate', async (t) => {
  const { expense } = await inDollars()
  const savings = await createAccount({ userId, name: 'Savings', behavior: 'savings' })
  const asked = quoting(t, [])

  await assert.rejects(
    declareMovement(person, { ...expense, targetActor: undefined, targetAccountId: savings.id }),
    refusal('transfer_stays_eur'),
  )
  await assert.rejects(
    declareMovement(person, { ...expense, currency: undefined, eurAmount: '100' }),
    refusal('needless_eur_amount'),
  )
  // Neither needs a rate, so neither asks for one.
  assert.deepEqual(asked, [])
  await assert.rejects(declareMovement(person, { ...expense, currency: 'XXX' }), refusal('no_exchange_rate'))
  assert.deepEqual(asked, ['XXXEUR=X'])
})

test('a close too far from the movement day is not that day rate', async (t) => {
  const { expense } = await inDollars()
  quoting(t, ON_THE_2ND)
  await assert.rejects(
    declareMovement(person, { ...expense, happenedOn: '2026-03-01' }),
    refusal('no_exchange_rate'),
  )
})

test('declares an income in a foreign currency too', async (t) => {
  const { checking, shop } = await inDollars()
  quoting(t, [{ quotedOn: '2026-01-02', price: 0.85 }])

  const income = await declared({
    happenedOn: '2026-01-02',
    amount: '1000',
    currency: 'USD',
    sourceActor: { id: shop.id },
    targetAccountId: checking.id,
  })
  assert.equal(income.kind, 'income')
  assert.deepEqual(income.amount, eur('850.00'))
  assert.equal(income.original?.currency, 'USD')
})

test('corrects the euros alone, redeclares the paid side, or drops a wrong original', async (t) => {
  const { expense } = await inDollars()
  quoting(t, ON_THE_2ND)
  const { id } = await declared(expense)

  // The statement shows the bank's own conversion: only the euros move.
  const restated = await corrected(id, { amount: '90.52' })
  assert.deepEqual(restated.amount, eur('90.52'))
  assert.deepEqual(restated.original, usd('99.00'))

  // The paid amount itself was mistyped: redeclared, reconverted at the day rate.
  const repaid = await corrected(id, { amount: '89', currency: 'USD' })
  assert.deepEqual(repaid.original, usd('89.00'))
  assert.deepEqual(repaid.amount, eur('80.10'))

  // It was never in dollars: EUR drops the original pair.
  const plain = await corrected(id, { amount: '89', currency: 'EUR' })
  assert.deepEqual(plain.amount, eur('89.00'))
  assert.equal(plain.original, null)
})

test('correcting a foreign expense into a transfer drops the original', async (t) => {
  const { checking, expense } = await inDollars()
  const savings = await createAccount({ userId, name: 'Savings', behavior: 'savings' })
  quoting(t, ON_THE_2ND)
  const { id, amount } = await declared(expense)

  // The euros move between two owned accounts: the foreign original would
  // dress an internal move as a payment, so it goes.
  const transfer = await corrected(id, {
    amount: amount.amount,
    sourceAccountId: checking.id,
    targetAccountId: savings.id,
    targetActor: null,
  })
  assert.equal(transfer.kind, 'transfer')
  assert.deepEqual(transfer.amount, eur('89.10'))
  assert.equal(transfer.original, null)
})

/** An expense account with a card cut off on the 25th, debited at the end of the month. */
async function withDeferredCard() {
  const { checking, expense } = await inDollars()
  const card = await createCard(userId, {
    name: 'Gold',
    accountId: checking.id,
    expiryMonth: '2029-09',
    debitMode: 'deferred',
    statementDay: 25,
    statementShift: 'none',
    debitDay: 31,
    debitShift: 'previous',
  })
  return { purchase: { ...expense, amount: '100', cardId: card.id }, expense }
}

test('a deferred purchase abroad converts at the rate of the purchase day', async (t) => {
  const { purchase } = await withDeferredCard()
  // One close, on the purchase day: the debit day, four weeks later, has none near it.
  quoting(t, ON_THE_2ND)
  const movement = await declared(purchase)
  assert.equal(movement.happenedOn, '2026-01-30')
  assert.deepEqual(movement.amount, eur('90.00'))
})

/**
 * A purchase of 10 March in dollars, debited at the end of its month, its euros
 * given by the bank: no rate was read for it. Only the rate of `day` is stored,
 * so that reading any other one asks the source, which has none.
 */
async function purchaseWithRateOf(t: TestContext, day: string) {
  const { purchase, expense } = await withDeferredCard()
  const paid = await declared({ ...purchase, happenedOn: '2026-03-10', eurAmount: '91' })
  assert.equal(paid.happenedOn, '2026-03-31')
  quoting(t, [{ quotedOn: day, price: 0.9 }])
  await declareMovement(person, { ...expense, happenedOn: day })
  t.mock.restoreAll()
  return { paid, asked: quoting(t, []) }
}

test('the foreign amount of a deferred purchase is corrected at the rate of the day it was bought', async (t) => {
  const { paid, asked } = await purchaseWithRateOf(t, '2026-03-10')
  const movement = await corrected(paid.id, { amount: '80', currency: 'USD' })
  assert.deepEqual(movement.amount, eur('72.00'))
  assert.equal(movement.happenedOn, '2026-03-31')
  assert.deepEqual(asked, [])
})

test('a foreign amount corrected with its day converts at the rate of the new day', async (t) => {
  const { paid, asked } = await purchaseWithRateOf(t, '2026-05-12')
  const movement = await corrected(paid.id, { amount: '80', currency: 'USD', happenedOn: '2026-05-12' })
  assert.deepEqual(movement.amount, eur('72.00'))
  assert.equal(movement.purchasedOn, '2026-05-12')
  assert.deepEqual(asked, [])
})

/** The first of a month of 2026, each at a rate of its own: an amount says which day it was converted on. */
const BY_MONTH: Close[] = Array.from({ length: 12 }, (_, index) => ({
  quotedOn: `2026-${String(index + 1).padStart(2, '0')}-01`,
  price: 0.5 + index / 100,
}))

const forgetRates = () => db()`delete from market.instrument where kind = 'currency'`

/** How many connections of this database hold a transaction open while waiting for their client. */
async function openTransactions(): Promise<number> {
  const [row] = await db()<[{ open: number }]>`
    select count(*)::int as open from pg_stat_activity
    where datname = current_database() and state like 'idle in transaction%'
  `
  return row.open
}

test('the source is asked with no transaction open', async (t) => {
  const { expense } = await inDollars()
  const open: number[] = []
  quoting(t, ON_THE_2ND, async () => open.push(await openTransactions()))

  const { id } = await declared(expense)
  assert.deepEqual(open, [0], 'to declare')
  await forgetRates()
  await corrected(id, { amount: '80', currency: 'USD' })
  assert.deepEqual(open, [0, 0], 'to correct')
})

test('a refused gesture writes no movement and keeps the closes it read', async (t) => {
  const { checking, expense } = await inDollars()
  await closeAccount(userId, checking.id, '2026-01-01')
  const asked = quoting(t, BY_MONTH)
  const abroad = { ...expense, targetActor: { name: 'Diner', create: true } }

  await assert.rejects(declareMovement(person, abroad), refusal('account_closed'))
  assert.deepEqual(await listMovements(userId), [])
  assert.deepEqual(
    (await listActors(person, {})).actors.map(({ name }) => name),
    ['Shop'],
  )
  const [stored] = await db()<[{ closes: number }]>`
    select count(*)::int as closes
    from market.instrument_price p join market.instrument i on i.id = p.instrument_id
    where i.price_source_ref = 'USDEUR=X'
  `
  assert.equal(stored.closes, BY_MONTH.length)
  assert.deepEqual(asked, ['USDEUR=X'])
})

test('a currency is corrected even when the day of the movement is corrected elsewhere meanwhile', async (t) => {
  const { expense } = await inDollars()
  const { id } = await declared({ ...expense, happenedOn: '2026-10-01', eurAmount: '90' })
  // The movement changes day for good while the rate of its former day is read.
  const asked = quoting(t, BY_MONTH, () =>
    asked.length === 1 ? corrected(id, { happenedOn: '2026-03-01' }) : undefined,
  )

  const { movement, createdActors } = await correctMovement(person, {
    id,
    amount: '40',
    currency: 'GBP',
    targetActor: { name: 'Pub', create: true },
  })
  assert.deepEqual(movement.original, { amount: '40.00', currency: 'GBP' })
  // The day corrected elsewhere stands, and the rate is the one of that day.
  assert.equal(movement.happenedOn, '2026-03-01')
  assert.deepEqual(movement.amount, eur('20.80'))
  // The gesture started again: who it creates is created once.
  assert.deepEqual(createdActors, [{ id: movement.targetActorId, name: 'Pub' }])
  assert.deepEqual((await listActors(person, {})).actors.map(({ name }) => name).sort(), ['Pub', 'Shop'])
})
