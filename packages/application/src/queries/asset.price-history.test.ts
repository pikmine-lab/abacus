import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { declareAsset, setManualPrice } from '@abacus/investments'
import { upsertInstrument } from '@abacus/market'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { assetPriceHistory, type Context, contextFor, Refusal, type RefusalCode } from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
    await tx`delete from market.instrument`
  })

const eur = (amount: string) => ({ amount, currency: 'EUR' })

let me: Context
let other: Context
/** An asset priced by hand, and one that is quoted, each with the same four prices. */
let house: string
let world: string

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  me = await contextFor('first')
  other = await contextFor('second')
  const instrument = await inTransaction(async (tx) => {
    const quoted = await upsertInstrument(tx, {
      kind: 'fund',
      priceSource: 'yahoo',
      priceSourceRef: 'CW8.PA',
      name: 'Fund',
    })
    house = (await declareAsset(tx, 'first', { name: 'House' })).id
    world = (await declareAsset(tx, 'first', { name: 'World', instrument: quoted })).id
    return quoted
  })
  for (const [on, price] of PRICES) {
    await inTransaction((tx) => setManualPrice(tx, 'first', house, { price, on: on as CalendarDate }))
    await db()`
      insert into market.instrument_price (instrument_id, quoted_on, price) values (${instrument.id}, ${on}, ${price})
    `
  }
})
afterEach(() => mock.reset())
after(async () => {
  await empty()
  await closeDb()
})

/** The last one is to come: a price may be typed for a day ahead. */
const PRICES = [
  ['2025-03-01', '100.00000000'],
  ['2026-03-01', '110.50000000'],
  ['2026-03-02', '0.12345678'],
  ['2999-01-01', '120.00000000'],
] as const

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('the prices of an asset come oldest first, whole or in a window, typed by hand or quoted', async () => {
  const all = PRICES.map(([day, price]) => ({ day, price: eur(price) }))
  for (const id of [house, world]) {
    assert.deepEqual(await assetPriceHistory(me, { id }), { days: all })
    assert.deepEqual(await assetPriceHistory(me, { id, from: '2026-03-01', to: '2026-03-02' }), {
      days: all.slice(1, 3),
    })
    assert.deepEqual(await assetPriceHistory(me, { id, from: '2026-03-02', to: '2026-03-01' }), { days: [] })
    // Counted back from the latest price, whatever the day it is.
    assert.deepEqual(await assetPriceHistory(me, { id, lastDays: 366 }), { days: all.slice(3) })
  }
})

test('the last days end on the latest price, which is one of them', async () => {
  await db()`delete from investments.asset_price where quoted_on = '2999-01-01'`
  const days = async (lastDays: number) =>
    (await assetPriceHistory(me, { id: house, lastDays })).days.map(({ day }) => day)
  assert.deepEqual(await days(1), ['2026-03-02'])
  assert.deepEqual(await days(2), ['2026-03-01', '2026-03-02'])
  assert.deepEqual(await days(366), ['2026-03-01', '2026-03-02'])
})

test('an asset without any price has an empty history', async () => {
  const id = await inTransaction(async (tx) => (await declareAsset(tx, 'first', { name: 'Shares' })).id)
  assert.deepEqual(await assetPriceHistory(me, { id }), { days: [] })
})

test('an asset that does not exist or is someone else’s is refused the same', async () => {
  for (const [person, id] of [
    [other, house],
    [other, world],
    [me, '00000000-0000-4000-8000-000000000000'],
  ] as const)
    await assert.rejects(assetPriceHistory(person, { id }), refusal('asset_not_found'))
})

test('half a window, two ways to say it, or a number of days out of bounds are refused', async () => {
  const window = { from: '2026-03-01', to: '2026-03-02' }
  for (const said of [
    { from: window.from },
    { to: window.to },
    { ...window, lastDays: 3 },
    { lastDays: 0 },
    { lastDays: 367 },
  ])
    await assert.rejects(
      assetPriceHistory(me, { id: house, ...said }),
      refusal('invalid_input'),
      JSON.stringify(said),
    )
  await assert.rejects(
    assetPriceHistory(me, { id: house, from: '2026-02-31', to: '2026-03-02' }),
    refusal('bad_day'),
  )
})

test('no source is asked', async () => {
  const { mock: asked } = mock.method(globalThis, 'fetch', async () => assert.fail('a source was asked'))
  assert.equal((await assetPriceHistory(me, { id: world })).days.length, 4)
  assert.equal(asked.callCount(), 0)
})

test('it is read in the same number of queries however many prices and assets there are', async () => {
  const typed = (from: number, to: number) => db()`
    with others as (
      insert into investments.asset (user_id, name)
      select 'first', 'Other ' || n from generate_series(${from}::int, ${to}::int) n returning id
    )
    insert into investments.asset_price (asset_id, quoted_on, price)
    select id, date '2020-01-01' + n, n from generate_series(${from}::int, ${to}::int) n,
      (select id from others union all select ${house}::uuid) priced (id)
  `
  const quoted = (from: number, to: number) => db()`
    insert into market.instrument_price (instrument_id, quoted_on, price)
    select instrument_id, date '2020-01-01' + n, n
    from investments.asset, generate_series(${from}::int, ${to}::int) n where id = ${world}
  `
  await assertSameQueryCount(
    () => assetPriceHistory(me, { id: house }),
    async (from, to) => void (await typed(from, to)),
  )
  await assertSameQueryCount(
    () => assetPriceHistory(me, { id: world }),
    async (from, to) => void (await quoted(from, to)),
  )
})
