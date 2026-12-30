import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import * as ledger from '@abacus/ledger'
import { type CalendarDate, closeDb, db, inTransaction, parseCalendarDate } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  accounts,
  type Context,
  contextFor,
  createAccount,
  dailyBalance,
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

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
})
after(async () => {
  await empty()
  await closeDb()
})

const day = (raw: string): CalendarDate => parseCalendarDate(raw) ?? assert.fail(raw)
const on = async (today: string): Promise<Context> => ({ ...(await contextFor('first')), today: day(today) })
const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const open = async (
  me: Context,
  name: string,
  openedOn: string,
  behavior: 'payment' | 'investment' = 'payment',
) => (await createAccount(me, { name, behavior, openingBalance: '100', openedOn })).id

/** The first and the last day answered, and how many. */
const span = (points: { day: string }[]) => [points[0]?.day, points.at(-1)?.day, points.length]

test('the curve of an investment account counts the money of its operations, as its balance does', async () => {
  const me = await on('2026-03-04')
  const accountId = await open(me, 'Broker', '2026-03-01', 'investment')
  await inTransaction((tx) =>
    ledger.recordCashEntry(tx, 'first', { accountId, happenedOn: day('2026-03-03'), amount: '-30.5' }),
  )
  const points = await dailyBalance(me, { accountId, from: '2026-03-02', to: '2026-03-04' })
  assert.deepEqual(points, [
    { day: '2026-03-02', accountId, balance: { amount: '100.00', currency: 'EUR' } },
    { day: '2026-03-03', accountId, balance: { amount: '69.50', currency: 'EUR' } },
    { day: '2026-03-04', accountId, balance: { amount: '69.50', currency: 'EUR' } },
  ])
  assert.deepEqual((await accounts(me, {}))[0]?.balance, points.at(-1)?.balance)
})

test('without a window, the month of today, from the first declared day when it is later', async () => {
  await createAccount(await on('2026-01-01'), { name: 'Empty', behavior: 'payment' })
  assert.deepEqual(span(await dailyBalance(await on('2026-02-10'), {})), ['2026-02-28', '2026-02-28', 1])

  await db()`delete from ledger.account`
  await open(await on('2026-02-10'), 'Checking', '2026-02-10')
  for (const [today, ...expected] of [
    ['2026-02-15', '2026-02-10', '2026-02-28', 19],
    ['2026-12-31', '2026-12-01', '2026-12-31', 31],
    ['2028-02-01', '2028-02-01', '2028-02-29', 29],
    ['2026-01-15', undefined, undefined, 0],
  ] as const)
    assert.deepEqual(span(await dailyBalance(await on(today), {})), expected, today)
})

test('a window is answered whole, or from the first declared day when asked to', async () => {
  const me = await on('2026-02-15')
  const window = { from: '2026-02-01', to: '2026-02-12' }
  await createAccount(me, { name: 'Empty', behavior: 'payment' })
  // Nothing declared: its last day alone, as without a window.
  assert.deepEqual(span(await dailyBalance(me, { ...window, declaredOnly: true })), [
    '2026-02-12',
    '2026-02-12',
    1,
  ])

  await db()`delete from ledger.account`
  await open(me, 'Checking', '2026-02-10')
  assert.deepEqual(span(await dailyBalance(me, window)), ['2026-02-01', '2026-02-12', 12])
  assert.deepEqual(span(await dailyBalance(me, { ...window, declaredOnly: true })), [
    '2026-02-10',
    '2026-02-12',
    3,
  ])
  const later = { from: '2026-02-11', to: '2026-02-12', declaredOnly: true }
  assert.deepEqual(span(await dailyBalance(me, later)), ['2026-02-11', '2026-02-12', 2])
})

test('every open account has its curve, a closed one has none', async () => {
  const me = await on('2026-02-15')
  const checking = await open(me, 'Checking', '2026-02-10')
  const closed = await open(me, 'Old', '2026-02-10')
  await inTransaction((tx) => ledger.closeAccount(tx, 'first', closed, day('2026-02-12')))
  const points = await dailyBalance(me, { from: '2026-02-14', to: '2026-02-15' })
  assert.deepEqual(
    points.map(({ accountId }) => accountId),
    [checking, checking],
  )
})

test('half a window, a day that does not exist and an unknown account are refused', async () => {
  const me = await on('2026-02-15')
  await assert.rejects(dailyBalance(me, { from: '2026-02-01' }), refusal('invalid_input'))
  await assert.rejects(dailyBalance(me, { to: '2026-02-01' }), refusal('invalid_input'))
  await assert.rejects(dailyBalance(me, { from: '2026-02-01', to: '2026-02-30' }), refusal('invalid_input'))
  await assert.rejects(
    dailyBalance(me, { accountId: '00000000-0000-4000-8000-000000000000' }),
    refusal('account_not_found'),
  )
})

test('the curves are read in the same number of queries however many accounts there are', async () => {
  const me = await on('2026-02-15')
  await assertSameQueryCount(
    () => dailyBalance(me, {}),
    async (from, to) => {
      await db()`
        insert into ledger.account (user_id, name, behavior, opening_balance, opened_on)
        select 'first', 'Account ' || n, 'payment', n, '2026-02-01'
        from generate_series(${from}::int, ${to}::int) n
      `
    },
  )
})
