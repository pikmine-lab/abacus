import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { type AssetSaid, declareAsset, recordOperations, setManualPrice } from '@abacus/investments'
import { upsertInstrument } from '@abacus/market'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { assets, type Context, contextFor, createAccount } from '../index.ts'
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

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  me = { ...(await contextFor('first')), today: day('2026-03-15') }
  other = { ...(await contextFor('second')), today: day('2026-03-15') }
})
afterEach(() => mock.reset())
after(async () => {
  await empty()
  await closeDb()
})

const asset = (said: AssetSaid, person = me) =>
  inTransaction(async (tx) => (await declareAsset(tx, person.userId, said)).id)
const priced = (id: string, price: string, on: string) =>
  inTransaction((tx) => setManualPrice(tx, me.userId, id, { price, on: day(on) }))
const world = (isin: string | null) =>
  inTransaction((tx) =>
    upsertInstrument(tx, {
      kind: 'fund',
      priceSource: 'yahoo',
      priceSourceRef: 'CW8.PA',
      name: 'Amundi MSCI World',
      isin,
    }),
  )
const bought = async (assetId: string, on: string, person = me) => {
  const { id: accountId } = await createAccount(person, { name: `Broker ${on}`, behavior: 'investment' })
  await inTransaction((tx) =>
    recordOperations(tx, person.userId, [
      { accountId, assetId, type: 'buy', quantity: '2', amount: '100', operatedOn: day(on) },
    ]),
  )
}

test('each asset says what it is, whether it is held, and its last price', async () => {
  const instrument = await world('FR0010315770')
  const quoted = await asset({ name: 'World', instrument })
  const house = await asset({ name: 'House', nature: 'real_estate' })
  const shares = await asset({ name: 'Shares' })
  await db()`
    insert into market.instrument_quote (instrument_id, price, currency, quoted_at)
    values (${instrument.id}, 709.07, 'EUR', now())
  `
  await priced(house, '0.12345678', '2026-03-01')
  await bought(quoted, '2026-03-02')

  assert.deepEqual(await assets(me, {}), {
    assets: [
      {
        ...{ id: house, name: 'House', nature: 'real_estate', held: false, instrument: null },
        price: eur('0.12345678'),
        manual: { price: eur('0.12345678'), on: '2026-03-01' },
      },
      {
        ...{ id: shares, name: 'Shares', nature: 'other', held: false },
        ...{ instrument: null, price: null, manual: null },
      },
      {
        ...{ id: quoted, name: 'World', nature: 'fund', held: true },
        instrument: {
          ...{ priceSource: 'yahoo', priceSourceRef: 'CW8.PA' },
          // Named by its reference until its source gives a name: see upsertInstrument.
          ...{ name: 'CW8.PA', isin: 'FR0010315770' },
        },
        price: eur('709.07000000'),
        manual: null,
      },
    ],
  })
})

test('an asset is held from the day of its first purchase, as the person counts days', async () => {
  const id = await asset({ name: 'House' })
  await bought(id, '2026-03-16')
  const held = async (today: string) => (await assets({ ...me, today: day(today) }, {})).assets[0]?.held
  assert.deepEqual([await held('2026-03-15'), await held('2026-03-16')], [false, true])
})

test('someone else who follows the same instrument has an asset of their own', async () => {
  const instrument = await world(null)
  const mine = await asset({ name: 'World', instrument })
  const theirs = await asset({ name: 'Monde', instrument }, other)
  await bought(theirs, '2026-03-02', other)
  const read = async (person: Context) =>
    (await assets(person, {})).assets.map(({ id, name, held }) => [id, name, held])
  assert.deepEqual(await read(me), [[mine, 'World', false]])
  assert.deepEqual(await read(other), [[theirs, 'Monde', true]])
})

test('no source is asked, even for a price never read', async () => {
  const { mock: asked } = mock.method(globalThis, 'fetch', async () => assert.fail('a source was asked'))
  await asset({ name: 'World', instrument: await world(null) })
  assert.equal((await assets(me, {})).assets[0]?.price, null)
  assert.equal(asked.callCount(), 0)
})

test('they are read in the same number of queries however many there are', async () => {
  const add = async (from: number, to: number) => {
    await db()`
      with numbers as (select n from generate_series(${from}::int, ${to}::int) n),
      instruments as (
        insert into market.instrument (kind, price_source, price_source_ref, name)
        select 'fund', 'yahoo', 'REF' || n, 'Fund' from numbers where n % 2 = 0 returning id, price_source_ref
      ),
      accounts as (
        insert into ledger.account (user_id, name, behavior)
        select 'first', 'Account ' || n, 'investment' from numbers returning id, name
      ),
      assets as (
        insert into investments.asset (user_id, name, instrument_id, nature)
        select 'first', 'Asset ' || n, i.id, case when i.id is null then 'bond' end
        from numbers left join instruments i on i.price_source_ref = 'REF' || n returning id, name
      )
      insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
      select 'first', a.id, s.id, 'buy', 1, 1, date '2026-01-01' from numbers
      join accounts a on a.name = 'Account ' || n join assets s on s.name = 'Asset ' || n
    `
  }
  await assertSameQueryCount(() => assets(me, {}), add)
})
