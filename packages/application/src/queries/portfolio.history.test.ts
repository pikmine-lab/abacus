import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { setTimeZone } from '@abacus/identity'
import { declareAsset, type OperationSaid, recordOperations, setManualPrice } from '@abacus/investments'
import { upsertInstrument } from '@abacus/market'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { settleCash } from '../gestures/operation.shared.ts'
import {
  type Context,
  contextFor,
  createAccount,
  portfolio,
  portfolioHistory,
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
    await tx`delete from market.instrument`
  })

const day = (text: string) => text as CalendarDate
const eur = (amount: string) => ({ amount, currency: 'EUR' })

let me: Context
let other: Context
let broker: string

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  me = { ...(await contextFor('first')), today: day('2026-03-15') }
  other = { ...(await contextFor('second')), today: day('2026-03-15') }
  const opened = { behavior: 'investment', openingBalance: '1000', openedOn: '2026-01-01' } as const
  broker = (await createAccount(me, { name: 'Broker', ...opened })).id
})
afterEach(() => mock.reset())
after(async () => {
  await empty()
  await closeDb()
})

const record = (said: OperationSaid[]) =>
  inTransaction(async (tx) => {
    const { cash } = await recordOperations(tx, 'first', said)
    await settleCash(tx, 'first', cash)
  })
const buy = (assetId: string, on: string, amount = '100'): OperationSaid => ({
  ...{ accountId: broker, assetId, type: 'buy', quantity: '1', amount },
  operatedOn: day(on),
})

/** A house bought 100 on March 10th, worth 100, then 130 on the 12th and 90 on the 13th. */
async function house(): Promise<string> {
  const id = await inTransaction(async (tx) => (await declareAsset(tx, 'first', { name: 'House' })).id)
  await record([buy(id, '2026-03-10')])
  for (const [on, price] of [
    ['2026-03-10', '100'],
    ['2026-03-12', '130'],
    ['2026-03-13', '90'],
  ] as const)
    await inTransaction((tx) => setManualPrice(tx, 'first', id, { price, on: day(on) }))
  return id
}

const quoted = (reference: string) =>
  inTransaction(async (tx) => {
    const said = { kind: 'fund', priceSource: 'yahoo', priceSourceRef: reference, name: 'Fund' } as const
    const instrument = await upsertInstrument(tx, said)
    return (await declareAsset(tx, 'first', { name: reference, instrument })).id
  })

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

/** A day of the house: its price, and the 900 of cash its purchase left. */
const at = (on: string, holdings: string, value: string, performance: string) => ({
  ...{ day: on, holdings: eur(holdings), value: eur(value) },
  ...{ contributions: eur('1000.00'), performance: eur(performance) },
})

const NOTHING = { history: null, days: null }

test('a history says where it started and ended, its best and worst day, and each day when asked', async () => {
  await house()
  const days = [
    at('2026-03-10', '100.00', '1000.00', '0.00'),
    at('2026-03-11', '100.00', '1000.00', '0.00'),
    at('2026-03-12', '130.00', '1030.00', '30.00'),
    at('2026-03-13', '90.00', '990.00', '-10.00'),
    at('2026-03-14', '90.00', '990.00', '-10.00'),
    at('2026-03-15', '90.00', '990.00', '-10.00'),
  ]
  const history = {
    ...{ from: '2026-03-10', to: '2026-03-15', step: 'day' },
    ...{ start: days[0], end: days[5], high: days[2], low: days[3] },
    milestones: days,
  }
  assert.deepEqual(await portfolioHistory(me, { days: true }), { history, days })
  assert.deepEqual(await portfolioHistory(me, {}), { history, days: null })
  assert.deepEqual(await portfolioHistory(me, { days: false }), { history, days: null })
})

test('its last day is what the portfolio is worth today', async () => {
  await house()
  const { history } = await portfolioHistory(me, {})
  const { totals } = await portfolio(me, {})
  assert.deepEqual(
    [history?.end.value, history?.end.performance, history?.end.contributions],
    [totals.value, totals.totalReturn, totals.netContributions],
  )
})

test('a long window goes by month, and its days stay whole', async () => {
  await house()
  const { history, days } = await portfolioHistory(me, { to: '2026-04-30', days: true })
  assert.equal(history?.step, 'month')
  assert.deepEqual(
    history?.milestones.map(({ day }) => day),
    ['2026-03-31', '2026-04-30'],
  )
  assert.equal(days?.length, 22 + 30)
})

/**
 * The bounds a window comes down to. Its days are not read: a window of ten years has
 * 3650 of them, and the first test already checks that the days start and end where the
 * history does.
 */
const reach = async (said: Parameters<typeof portfolioHistory>[1], person = me) => {
  const { history } = await portfolioHistory(person, said)
  return history && [history.from, history.to]
}

test('a window goes from the first operation to today, unless it says otherwise', async () => {
  await house()
  assert.deepEqual(await reach({}), ['2026-03-10', '2026-03-15'])
  assert.deepEqual(await reach({ from: '0001-01-01' }), ['2026-03-10', '2026-03-15'])
  assert.deepEqual(await reach({ from: '2026-03-12' }), ['2026-03-12', '2026-03-15'])
  assert.deepEqual(await reach({ to: '2026-03-11' }), ['2026-03-10', '2026-03-11'])
  assert.deepEqual(await reach({ from: '2026-03-13', to: '2026-03-13' }), ['2026-03-13', '2026-03-13'])
})

test('a window ends ten years after today at the latest, whatever day it asks for', async () => {
  await house()
  assert.deepEqual(await reach({ to: '2036-03-14' }), ['2026-03-10', '2036-03-14'])
  for (const to of ['2036-03-15', '2036-03-16', '2126-01-01', '9999-12-31'])
    assert.deepEqual(await reach({ to }), ['2026-03-10', '2036-03-15'], to)
  // A leap day has no tenth anniversary.
  const leap = { ...me, today: day('2028-02-29') }
  assert.deepEqual(await reach({ to: '9999-12-31' }, leap), ['2026-03-10', '2038-02-28'])
})

test('a window that leaves no day has no history, and neither has someone without an operation', async () => {
  assert.deepEqual(await portfolioHistory(me, { days: true }), NOTHING)
  await house()
  for (const said of [
    { from: '2026-03-16' },
    { to: '2026-03-09' },
    { from: '2026-03-14', to: '2026-03-12' },
    { from: '9999-12-31', to: '2026-03-12' },
  ])
    assert.deepEqual(await portfolioHistory(me, { ...said, days: true }), NOTHING, JSON.stringify(said))
  assert.deepEqual(await portfolioHistory(other, { days: true }), NOTHING)
})

test('a day that does not exist is refused', async () => {
  for (const said of [{ from: '2026-02-31' }, { to: '0000-01-01' }, { to: 'tomorrow' }])
    await assert.rejects(portfolioHistory(me, said), refusal('bad_day'), JSON.stringify(said))
})

test('it goes up to the day of the person', async () => {
  // Already November 1st in Auckland, still October 31st in New York.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  await house()
  const lastDay = async (timeZone: string) => {
    await setTimeZone(db(), me.userId, timeZone)
    return (await portfolioHistory(await contextFor(me.userId), {})).history?.to
  }
  assert.equal(await lastDay('Pacific/Auckland'), '2026-11-01')
  assert.equal(await lastDay('America/New_York'), '2026-10-31')
})

test('the prices are read first, outside any transaction, and the last ones stand when the source fails', async () => {
  await record([buy(await quoted('CW8.PA'), '2026-03-10')])
  const open: number[] = []
  const noon = (on: string) => Date.parse(`${on}T12:00:00Z`) / 1000
  const { mock: asked } = mock.method(globalThis, 'fetch', async () => {
    const [row] = await db()<[{ open: number }]>`
      select count(*)::int as open from pg_stat_activity
      where datname = current_database() and state like 'idle in transaction%'
    `
    open.push(row.open)
    const meta = { regularMarketPrice: 150, regularMarketTime: noon('2026-03-15'), currency: 'EUR' }
    const timestamp = [noon('2026-03-10'), noon('2026-03-12')]
    const indicators = { adjclose: [{ adjclose: [100, 120] }] }
    return Response.json({ chart: { result: [{ meta, timestamp, indicators }] } })
  })
  const performances = async () =>
    (await portfolioHistory(me, { days: true })).days?.map(({ performance }) => Number(performance.amount))
  assert.deepEqual(await performances(), [0, 0, 20, 20, 20, 50])
  assert.deepEqual([asked.callCount(), open], [2, [0, 0]])

  await db()`update market.instrument_quote set fetched_at = now() - interval '2 days'`
  mock.reset()
  const failing = mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed')
  })
  assert.deepEqual(await performances(), [0, 0, 20, 20, 20, 50])
  assert.ok(failing.mock.callCount() > 0)
})

test('told not to refresh, it asks no source, however old the prices are', async () => {
  await record([buy(await quoted('CW8.PA'), '2026-03-10')])
  const instrument = db()`select id from market.instrument`
  await db()`
    insert into market.instrument_quote (instrument_id, price, currency, quoted_at, fetched_at)
    select id, 150, 'EUR', '2026-03-10', now() - interval '2 days' from (${instrument}) held
  `
  await db()`insert into market.instrument_price (instrument_id, quoted_on, price) select id, '2026-03-10', 120 from (${instrument}) held`
  const { mock: asked } = mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed')
  })
  const stored = await portfolioHistory(me, { refresh: false, days: true })
  assert.equal(asked.callCount(), 0)
  assert.equal(stored.history?.end.performance.amount, '20.00')

  assert.deepEqual(await portfolioHistory(me, { refresh: true, days: true }), stored)
  const explicit = asked.callCount()
  assert.ok(explicit > 0)
  assert.deepEqual(await portfolioHistory(me, { days: true }), stored)
  assert.equal(asked.callCount(), 2 * explicit)
})

/** Accounts, and on each an asset of its own, quoted and up to date or priced by hand, and one they all share. */
async function held(from: number, to: number): Promise<void> {
  await db()`
    with numbers as (select n from generate_series(${from}::int, ${to}::int) n),
    accounts as (
      insert into ledger.account (user_id, name, behavior)
      select 'first', 'Account ' || n, 'investment' from numbers returning id, name
    ),
    instruments as (
      insert into market.instrument (kind, price_source, price_source_ref, name)
      select 'fund', 'yahoo', 'REF' || n, 'Fund' from numbers where n % 2 = 0 returning id, price_source_ref
    ),
    quotes as (
      insert into market.instrument_quote (instrument_id, price, currency, quoted_at, fetched_at)
      select id, 12, 'EUR', now(), now() from instruments
    ),
    closes as (
      insert into market.instrument_price (instrument_id, quoted_on, price)
      select id, current_date - ago, 11 from instruments, (values (0), (60), (300)) days (ago)
    ),
    assets as (
      insert into investments.asset (user_id, name, instrument_id, nature, manual_price, manual_priced_on)
      select 'first', 'Asset ' || n, i.id, case when i.id is null then 'bond' end,
             case when i.id is null then 9 end, case when i.id is null then date '2026-03-01' end
      from numbers left join instruments i on i.price_source_ref = 'REF' || n
      returning id, name
    ),
    bought as (
      select a.id as account_id, h.id as asset_id from numbers
      join accounts a on a.name = 'Account ' || n join assets h on h.name = 'Asset ' || n
      union all
      select a.id, s.id from accounts a, investments.asset s where s.user_id = 'first' and s.name = 'House'
    )
    insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
    select 'first', account_id, asset_id, 'buy', 2, 20, date '2026-03-02' from bought
  `
}

test('it is read in the same number of queries however many accounts and assets there are', async () => {
  await house()
  await assertSameQueryCount(() => portfolioHistory(me, { days: true }), held)
})
