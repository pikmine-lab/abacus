import assert from 'node:assert/strict'
import { after, beforeEach, type TestContext, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createFinancing,
  createSubscription,
  movements,
  Refusal,
  type RefusalCode,
} from '../index.ts'

/*
 * What an occurrence billed in a foreign currency is worth once confirmed: the
 * rate of which day, read when, and what becomes of it when another
 * confirmation overtakes this one.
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
let billed: { actor: { id: string }; accountId: string; currency: string }

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  billed = { accountId: checking.id, actor: { id: shop.id }, currency: 'USD' }
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const usd = (amount: string) => ({ amount, currency: 'USD' })
const eur = (amount: string) => ({ amount, currency: 'EUR' })

interface Close {
  quotedOn: string
  price: number
}

const MONTHS = Array.from({ length: 12 }, (_, index) => `2025-${String(index + 1).padStart(2, '0')}-01`)
/** The first of each month of 2025, each at a rate of its own: an amount says which day it was converted on. */
const BY_MONTH: Close[] = MONTHS.map((quotedOn, index) => ({ quotedOn, price: 0.5 + index / 100 }))
/** What ten dollars are worth on the first of a month, January being 0. */
const tenDollars = (month: number) => eur((5 + month / 10).toFixed(2))

/** The source answers with these closes from now on; gives the pairs it was asked for. */
function quoting(t: TestContext, closes: () => Close[], whileAsked: () => unknown = () => {}): string[] {
  const asked: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? ''))
    await whileAsked()
    const quoted = closes()
    const result = {
      meta: { currency: 'EUR' },
      timestamp: quoted.map(({ quotedOn }) => Date.parse(`${quotedOn}T12:00:00Z`) / 1000),
      indicators: { adjclose: [{ adjclose: quoted.map(({ price }) => price) }] },
    }
    return Response.json({ chart: { result: [result], error: null } })
  })
  return asked
}

/** What declaring a commitment in dollars asks for. */
const quotingToday = (t: TestContext) => quoting(t, () => [{ quotedOn: person.today, price: 0.9 }])

/** Drops every stored rate, so that the next gesture has to ask the source. */
const forgetRates = () => db()`delete from market.instrument where kind = 'currency'`

/** Ten dollars a month from January 1st, 2025, or a financing of three times as much. Leaves no rate behind. */
async function inDollars(t: TestContext, kind: 'subscription' | 'financing' = 'subscription') {
  quotingToday(t)
  const first = { ...billed, periodUnit: 'month' as const, firstDueOn: MONTHS[0]! }
  const { commitment } =
    kind === 'subscription'
      ? await createSubscription(person, { ...first, label: 'Cloud', amount: '10' })
      : await createFinancing(person, { ...first, label: 'Gear', totalAmount: '30', installmentsTotal: 3 })
  await forgetRates()
  return commitment.id
}

/** What was paid, oldest first. */
const paid = async () =>
  (await movements(person, {})).movements
    .map(({ happenedOn, amount, original }) => ({ happenedOn, amount, original }))
    .sort((a, b) => (a.happenedOn < b.happenedOn ? -1 : 1))

const paidInMonths = (...months: number[]) =>
  months.map((month) => ({ happenedOn: MONTHS[month]!, amount: tenDollars(month), original: usd('10.00') }))

/** How many connections of this database hold a transaction open while waiting for their client. */
async function openTransactions(): Promise<number> {
  const [row] = await db()<[{ open: number }]>`
    select count(*)::int as open from pg_stat_activity
    where datname = current_database() and state like 'idle in transaction%'
  `
  return row.open
}

for (const kind of ['subscription', 'financing'] as const)
  test(`an occurrence of a ${kind} in dollars converts at the rate of its day, read with no transaction open`, async (t) => {
    const id = await inDollars(t, kind)
    const open: number[] = []
    quoting(
      t,
      () => BY_MONTH,
      async () => open.push(await openTransactions()),
    )

    const { movement, settled } = await confirmOccurrence(person, { id })
    assert.deepEqual([movement.amount, movement.original], [tenDollars(0), usd('10.00')])
    assert.deepEqual([settled.expected, settled.differs], [usd('10.00'), false])
    assert.deepEqual(open, [0])

    // The stored closes serve the next one.
    assert.deepEqual((await confirmOccurrence(person, { id })).movement.amount, tenDollars(1))
    assert.deepEqual(open, [0])
  })

test('paid on another day than it was due, an occurrence converts at the rate of that day', async (t) => {
  const id = await inDollars(t)
  const asked = quoting(t, () => [{ quotedOn: '2025-01-20', price: 0.8 }])
  const { movement } = await confirmOccurrence(person, { id, happenedOn: '2025-01-20' })
  assert.deepEqual([movement.happenedOn, movement.amount], ['2025-01-20', eur('8.00')])
  assert.deepEqual(asked, ['USDEUR=X'])

  // The next one is due on a day no close is stored for, and paid on one that has its own.
  await confirmOccurrence(person, { id, happenedOn: '2025-01-21' })
  assert.deepEqual(asked, ['USDEUR=X'])
})

test('the euros the bank moved win over the rate, and the new usual amount stays in dollars', async (t) => {
  const id = await inDollars(t)
  const asked = quoting(t, () => BY_MONTH)
  const { movement, settled } = await confirmOccurrence(person, {
    id,
    amount: '12',
    eurAmount: '10.42',
    usualFromNowOn: true,
  })
  assert.deepEqual([movement.amount, movement.original], [eur('10.42'), usd('12.00')])
  assert.deepEqual([settled.expected, settled.usualChanged], [usd('10.00'), true])
  assert.deepEqual(asked, [])

  const [price] = await db()`
    select amount, currency from commitments.commitment_event where type = 'price_changed'
  `
  assert.deepEqual({ ...price }, usd('12.00'))
  assert.deepEqual((await confirmOccurrence(person, { id })).settled.expected, usd('12.00'))
})

test('the share of an occurrence in dollars is the same part of the euros paid', async (t) => {
  const flatmate = await createActor(person, { name: 'Flatmate' })
  quotingToday(t)
  const { commitment } = await createSubscription(person, {
    ...billed,
    label: 'Cloud',
    amount: '10',
    periodUnit: 'month',
    firstDueOn: MONTHS[0]!,
    refundShares: [{ debtor: { id: flatmate.id }, amount: '4' }],
  })
  const { movement } = await confirmOccurrence(person, { id: commitment.id, eurAmount: '6' })
  const shares = await db()`select amount from advance_share where movement_id = ${movement.id}`
  assert.deepEqual(
    shares.map(({ amount }) => amount),
    ['2.40'],
  )
})

test('the share of an occurrence in dollars that comes to half a cent is rounded up', async (t) => {
  const flatmate = await createActor(person, { name: 'Flatmate' })
  quotingToday(t)
  const { commitment } = await createSubscription(person, {
    ...billed,
    label: 'Cloud',
    amount: '10',
    periodUnit: 'month',
    firstDueOn: MONTHS[0]!,
    refundShares: [{ debtor: { id: flatmate.id }, amount: '3.35' }],
  })
  // At 0.30, 1.005 euros: as numbers of JavaScript, 1.0049999.
  const { movement } = await confirmOccurrence(person, { id: commitment.id, eurAmount: '3' })
  const [share] = await db()`select amount from advance_share where movement_id = ${movement.id}`
  assert.equal(share?.amount, '1.01')
})

test('no rate for the day refuses the confirmation, which leaves nothing', async (t) => {
  const id = await inDollars(t)
  quoting(t, () => [])
  await assert.rejects(confirmOccurrence(person, { id }), refusal('no_exchange_rate'))
  assert.deepEqual(await paid(), [])
})

/** A source that keeps its answers until this many gestures wait for them. */
function heldUntil(gestures: number) {
  const reached = Promise.withResolvers<void>()
  let waiting = 0
  return () => {
    waiting += 1
    if (waiting === gestures) reached.resolve()
    return reached.promise
  }
}

test('an occurrence confirmed elsewhere while its rate was read lets the next one be confirmed', async (t) => {
  const id = await inDollars(t)
  const asked = quoting(
    t,
    () => BY_MONTH,
    () => (asked.length === 1 ? confirmOccurrence(person, { id, eurAmount: '5' }) : undefined),
  )
  const { movement, settled } = await confirmOccurrence(person, { id })
  assert.deepEqual([movement.happenedOn, movement.amount], [MONTHS[1], tenDollars(1)])
  assert.equal(settled.dueOn, MONTHS[1])
  assert.deepEqual(await paid(), paidInMonths(0, 1))
})

test('the one the person saw, confirmed elsewhere while its rate was read, is not settled again', async (t) => {
  const id = await inDollars(t)
  const seen = { id, dueOn: MONTHS[0]! }
  const asked = quoting(
    t,
    () => BY_MONTH,
    () => (asked.length === 1 ? confirmOccurrence(person, { ...seen, eurAmount: '5' }) : undefined),
  )
  await assert.rejects(confirmOccurrence(person, seen), refusal('occurrence_settled'))
  assert.deepEqual(await paid(), paidInMonths(0))
})

test('five confirmations sent at once settle five occurrences, each at its own rate', async (t) => {
  const id = await inDollars(t)
  quoting(t, () => BY_MONTH, heldUntil(5))
  await Promise.all(Array.from({ length: 5 }, () => confirmOccurrence(person, { id })))
  assert.deepEqual(await paid(), paidInMonths(0, 1, 2, 3, 4))
})

test('five confirmations of the same day sent at once settle one occurrence', async (t) => {
  const id = await inDollars(t)
  quoting(t, () => BY_MONTH, heldUntil(5))
  const answers = await Promise.allSettled(
    Array.from({ length: 5 }, () => confirmOccurrence(person, { id, dueOn: MONTHS[0]! })),
  )
  assert.equal(answers.filter(({ status }) => status === 'fulfilled').length, 1)
  for (const answer of answers)
    if (answer.status === 'rejected') assert.ok(refusal('occurrence_settled')(answer.reason), answer.reason)
  assert.deepEqual(await paid(), paidInMonths(0))
})

test('overtaken each time it starts again, a confirmation is refused for that reason and leaves nothing', async (t) => {
  const id = await inDollars(t)
  // Far enough apart for no close to serve two of them.
  const dayOf = (turn: number) =>
    new Date(Date.parse('2024-01-01T00:00:00Z') + turn * 10 * 86_400_000).toISOString().slice(0, 10)
  await db()`update commitments.commitment set next_due_on = ${dayOf(0)} where id = ${id}`
  const open: number[] = []
  quoting(
    t,
    () => [{ quotedOn: dayOf(open.length - 1), price: 0.9 }],
    async () => {
      open.push(await openTransactions())
      await db()`update commitments.commitment set next_due_on = ${dayOf(open.length)} where id = ${id}`
    },
  )
  await assert.rejects(confirmOccurrence(person, { id }), refusal('rate_not_read'))
  assert.deepEqual(await paid(), [])
  // Several confirmations sent at once each start again as many times as there are before them.
  assert.ok(open.length >= 12, `${open.length} tries`)
  assert.ok(open.every((transactions) => transactions === 0))
})
