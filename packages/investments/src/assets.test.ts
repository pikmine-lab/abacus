import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { type NewInstrument, upsertInstrument } from '@abacus/market'
import { closeDb, db, type Executor, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type AssetSaid,
  assetPrices,
  attachPlan,
  declareAsset,
  followedInstruments,
  listAssets,
  renameAsset,
  setManualPrice,
  stopFollowing,
} from './assets.ts'
import { recordOperations } from './operations.ts'
import { type Asset, assetsOf, plansOf } from './rows.ts'
import type { AssetNature } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'assets-owner'
const STRANGER = 'assets-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, 'a')}`
const MISSING = id(0)
const CHECKING = id(1)
const BROKER = id(2)
const OTHER_BROKER = id(3)
const THEIR_CHECKING = id(4)
const THEIR_BROKER = id(5)
const PLAN = id(21)
const STOPPED_PLAN = id(22)
const SUBSCRIPTION = id(23)
const THEIR_PLAN = id(24)

const TODAY = '2026-03-10' as CalendarDate
const day = (text: string) => text as CalendarDate

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user, market.instrument cascade`
  })
}

beforeEach(async () => {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment'), ('${BROKER}', '${OWNER}', 'Broker', 'investment'),
        ('${OTHER_BROKER}', '${OWNER}', 'Other broker', 'investment'),
        ('${THEIR_CHECKING}', '${STRANGER}', 'Everyday', 'payment'), ('${THEIR_BROKER}', '${STRANGER}', 'Broker', 'investment');
      insert into ledger.actor (id, user_id, name) values ('${id(31)}', '${OWNER}', 'Landlord');
      insert into commitments.commitment (id, user_id, kind, label, account_id, amount, period_unit, next_due_on, cancelled_on,
                                          actor_id, target_account_id, target_account_behavior) values
        ('${PLAN}', '${OWNER}', 'investment_plan', 'Fund', '${CHECKING}', 50, 'month', '2026-03-10', null, null, '${BROKER}', 'investment'),
        ('${STOPPED_PLAN}', '${OWNER}', 'investment_plan', 'House', '${CHECKING}', 50, 'month', '2026-03-10', '2026-02-15', null, '${BROKER}', 'investment'),
        ('${SUBSCRIPTION}', '${OWNER}', 'subscription', 'Rent', '${CHECKING}', 900, 'month', '2026-03-10', null, '${id(31)}', null, null),
        ('${THEIR_PLAN}', '${STRANGER}', 'investment_plan', 'Fund', '${THEIR_CHECKING}', 50, 'month', '2026-03-10', null, null, '${THEIR_BROKER}', 'investment');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

const refused = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const namesOf = (assets: readonly { name: string }[]) => assets.map(({ name }) => name)

const WORLD: NewInstrument = {
  kind: 'security',
  priceSource: 'yahoo',
  priceSourceRef: 'CW8.PA',
  name: 'Amundi MSCI World',
}

/** What a gesture does: the instrument is recorded in the market, then the asset is declared. */
async function declareIn(
  tx: Executor,
  userId: string,
  { instrument, ...said }: Omit<AssetSaid, 'instrument'> & { instrument?: NewInstrument },
): Promise<Asset> {
  return await declareAsset(
    tx,
    userId,
    instrument ? { ...said, instrument: await upsertInstrument(tx, instrument) } : said,
  )
}
const declare = (userId: string, said: Parameters<typeof declareIn>[2]) =>
  inTransaction((tx) => declareIn(tx, userId, said))
const price = (userId: string, assetId: string, amount: string, on: string) =>
  inTransaction((tx) => setManualPrice(tx, userId, assetId, { price: amount, on: day(on) }))
const forget = (userId: string, assetId: string) => inTransaction((tx) => stopFollowing(tx, userId, assetId))
const attach = (userId: string, commitmentId: string, assetId: string) =>
  inTransaction((tx) => attachPlan(tx, userId, commitmentId, assetId))
const list = (userId: string, on: CalendarDate = TODAY) => listAssets(db(), userId, on)
/** Plain lists: what the driver gives is no plain array. */
const kept = async (userId: string) => [...(await assetsOf(db(), userId))]
const pricesOf = async (
  ...[userId, assetId, window]: [string, string, Parameters<typeof assetPrices>[3]?]
) => [...(await assetPrices(db(), userId, assetId, window))]

/** An operation, as its table keeps it: what it moved on the account is not read here. */
async function trade(
  sql: Executor,
  assetId: string,
  {
    type = 'buy',
    quantity = 1,
    on = '2026-02-10',
    accountId = BROKER,
    userId = OWNER,
  }: {
    type?: 'buy' | 'sell' | 'dividend'
    quantity?: number
    on?: string
    accountId?: string
    userId?: string
  } = {},
): Promise<void> {
  await sql`
    insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
    values (${userId}, ${accountId}, ${assetId}, ${type}, ${type === 'dividend' ? null : quantity}, 100, ${on})
  `
}

test('two people who hold the same fund share one instrument, under their own names', async () => {
  const mine = await declare(OWNER, { name: 'Monde', instrument: WORLD })
  const theirs = await declare(STRANGER, {
    name: 'World ETF',
    instrument: { ...WORLD, name: 'Something else' },
  })
  assert.notEqual(mine.id, theirs.id)

  const [held] = await list(OWNER)
  const [heldByThem] = await list(STRANGER)
  assert.equal(held?.name, 'Monde')
  assert.equal(heldByThem?.name, 'World ETF')
  assert.equal(held.instrumentId, heldByThem.instrumentId)
  // The first declaration names the shared row: a second holder renames nothing of what others read.
  assert.equal(held.instrument?.name, 'Amundi MSCI World')
  assert.deepEqual(heldByThem.instrument, held.instrument)
})

test('declaring an instrument already held gives back the asset that is there, whatever the name', async () => {
  const first = await declare(OWNER, { name: 'World', instrument: WORLD })
  await declare(OWNER, { name: 'House share' })
  assert.deepEqual(await declare(OWNER, { name: 'Monde', instrument: WORLD }), first)
  // Even under a name another asset has.
  assert.deepEqual(await declare(OWNER, { name: 'House share', instrument: WORLD }), first)
  assert.deepEqual(namesOf(await list(OWNER)), ['House share', 'World'])
})

test('a name is given once by a person, whatever its case, quoted or not', async () => {
  await declare(OWNER, { name: 'House share' })
  const quoted = { name: 'HOUSE SHARE', instrument: WORLD }
  for (const again of [{ name: 'House share' }, { name: 'house SHARE' }, quoted])
    await assert.rejects(declare(OWNER, again), refused('asset_exists'))
  // Someone else’s names are their own.
  assert.equal((await declare(STRANGER, { name: 'House share' })).name, 'House share')
  assert.deepEqual(namesOf(await list(OWNER)), ['House share'])
})

test('an asset priced by hand needs no instrument, and is of no known nature until it is said', async () => {
  const bare = await declare(OWNER, { name: 'A thing' })
  assert.deepEqual(bare, {
    id: bare.id,
    name: 'A thing',
    instrumentId: null,
    nature: 'other',
    manualPrice: null,
    manualPricedOn: null,
  })
  assert.equal((await declare(OWNER, { name: 'House share', nature: 'real_estate' })).nature, 'real_estate')
  assert.deepEqual(
    (await list(OWNER)).map(({ instrument }) => instrument),
    [null, null],
  )
})

test('a nature said beside a source is refused, not dropped', async () => {
  await assert.rejects(
    declare(OWNER, { name: 'World', instrument: WORLD, nature: 'fund' }),
    refused('nature_comes_from_source'),
  )
  assert.equal((await declare(OWNER, { name: 'World', instrument: WORLD })).nature, null)
})

test('a quoted asset takes its mass from its source, and "other" until the source says', async () => {
  const quoted = (kind: NewInstrument['kind'], name: string) =>
    declare(OWNER, {
      name,
      instrument: { kind, priceSource: 'yahoo', priceSourceRef: `${name}.PA`, name },
    })
  await quoted('fund', 'World')
  await quoted('equity', 'Air')
  await quoted('crypto', 'Coin')
  await quoted('security', 'Untyped')
  await declare(OWNER, { name: 'House bond', nature: 'bond' })
  assert.deepEqual(Object.fromEntries((await list(OWNER)).map(({ name, mass }) => [name, mass])), {
    Air: 'equity',
    Coin: 'crypto',
    'House bond': 'bond',
    Untyped: 'other',
    World: 'fund',
  })
})

test('an asset takes another name, its own in another case included, never the one of another asset', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  await declare(OWNER, { name: 'Forest share' })
  const rename = (name: string) => inTransaction((tx) => renameAsset(tx, OWNER, house.id, name))

  assert.deepEqual(await rename('HOUSE share'), { ...house, name: 'HOUSE share' })
  assert.deepEqual(await rename('Flat'), { ...house, name: 'Flat' })
  await assert.rejects(rename('forest SHARE'), refused('asset_exists'))
  assert.deepEqual(namesOf(await list(OWNER)), ['Flat', 'Forest share'])
})

test('a price typed by hand is shown with its day, and kept among the past ones', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  assert.deepEqual(await price(OWNER, house.id, '105', '2026-02-20'), {
    ...house,
    manualPrice: '105.00000000',
    manualPricedOn: '2026-02-20',
  })
  assert.deepEqual(await price(OWNER, house.id, '110.5', '2026-03-01'), {
    ...house,
    manualPrice: '110.50000000',
    manualPricedOn: '2026-03-01',
  })
  assert.deepEqual(await pricesOf(OWNER, house.id), [
    { day: '2026-02-20', price: '105.00000000' },
    { day: '2026-03-01', price: '110.50000000' },
  ])
})

test('a price of the same day replaces it, and a worthless asset is priced zero', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  await price(OWNER, house.id, '105', '2026-02-20')
  const worthless = await price(OWNER, house.id, '0', '2026-02-20')
  assert.equal(worthless.manualPrice, '0.00000000')
  assert.deepEqual(await pricesOf(OWNER, house.id), [{ day: '2026-02-20', price: '0.00000000' }])
})

test('a price older than the one shown is kept among the past ones, and the one shown stays', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  const shown = await price(OWNER, house.id, '110', '2026-03-01')
  assert.deepEqual(await price(OWNER, house.id, '105', '2026-02-28'), shown)
  assert.deepEqual(await price(OWNER, house.id, '104', '2026-02-28'), shown)
  assert.deepEqual(await kept(OWNER), [shown])
  assert.deepEqual(await pricesOf(OWNER, house.id), [
    { day: '2026-02-28', price: '104.00000000' },
    { day: '2026-03-01', price: '110.00000000' },
  ])
  assert.equal((await price(OWNER, house.id, '109', '2026-03-01')).manualPrice, '109.00000000')
  assert.equal((await price(OWNER, house.id, '112', '2026-03-02')).manualPricedOn, '2026-03-02')
})

test('a quoted asset takes no price by hand', async () => {
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  await assert.rejects(price(OWNER, world.id, '700', '2026-02-20'), refused('asset_is_quoted'))
  assert.deepEqual(await kept(OWNER), [world])
})

test('a price below zero is refused before anything else', async () => {
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  for (const assetId of [world.id, MISSING])
    await assert.rejects(price(OWNER, assetId, '-0.01', '2026-02-20'), refused('bad_amount'))
})

test('a price holds ten digits once rounded to eight decimals, and nothing but a number', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  const highest = await price(OWNER, house.id, '9999999999.999999994', '2026-02-20')
  assert.equal(highest.manualPrice, '9999999999.99999999')
  for (const impossible of [
    '9999999999.999999995',
    '10000000000',
    '-0.000000001',
    '1e3',
    'NaN',
    'Infinity',
    '',
  ])
    await assert.rejects(price(OWNER, house.id, impossible, '2026-02-21'), refused('bad_amount'), impossible)
  assert.deepEqual(await kept(OWNER), [highest])
  assert.equal((await pricesOf(OWNER, house.id)).length, 1)
})

test('a name made of blanks is refused, for a new asset as for one that has a name', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  for (const name of ['', '   ', '\t\n', '\u00a0']) {
    await assert.rejects(declare(OWNER, { name }), refused('invalid_input'))
    await assert.rejects(declare(OWNER, { name, instrument: WORLD }), refused('invalid_input'))
    await assert.rejects(
      inTransaction((tx) => renameAsset(tx, OWNER, house.id, name)),
      refused('invalid_input'),
    )
  }
  assert.deepEqual(await kept(OWNER), [house])
})

test('a nature nobody knows is refused', async () => {
  for (const nature of ['gold', 'Fund', 'security'])
    await assert.rejects(
      declare(OWNER, { name: 'House share', nature: nature as AssetNature }),
      refused('invalid_input'),
    )
  assert.deepEqual(await kept(OWNER), [])
})

test('an asset nothing happened on is forgotten with its prices, and its instrument stays', async () => {
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  const house = await declare(OWNER, { name: 'House share' })
  await price(OWNER, house.id, '105', '2026-02-20')
  await declare(OWNER, { name: 'Forest share' })

  await forget(OWNER, world.id)
  await forget(OWNER, house.id)
  assert.deepEqual(namesOf(await list(OWNER)), ['Forest share'])
  assert.equal((await db()`select from investments.asset_price`).count, 0)
  assert.equal((await db()`select from market.instrument`).count, 1)
})

test('an asset that carries an operation is kept, a dividend or one to come included', async () => {
  const held = await declare(OWNER, { name: 'World', instrument: WORLD })
  await trade(db(), held.id, { on: '2999-01-01' })
  const paid = await declare(OWNER, { name: 'House share' })
  await trade(db(), paid.id, { type: 'dividend' })
  for (const asset of [held, paid])
    await assert.rejects(forget(OWNER, asset.id), refused('asset_has_operations'))
  assert.equal((await list(OWNER)).length, 2)
})

test('an asset a placement buys is kept, a stopped one included', async () => {
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  const house = await declare(OWNER, { name: 'House share' })
  await attach(OWNER, PLAN, world.id)
  await attach(OWNER, STOPPED_PLAN, house.id)
  for (const asset of [world, house])
    await assert.rejects(forget(OWNER, asset.id), refused('asset_has_plans'))
  // Said first when there are both: the operations are what would be lost.
  await trade(db(), world.id)
  await assert.rejects(forget(OWNER, world.id), refused('asset_has_operations'))

  await attach(OWNER, STOPPED_PLAN, world.id)
  await forget(OWNER, house.id)
  assert.deepEqual(namesOf(await list(OWNER)), ['World'])
})

test('a placement buys one asset, which another one replaces', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  const forest = await declare(OWNER, { name: 'Forest share' })
  await attach(OWNER, STOPPED_PLAN, house.id)
  for (const asset of [house, house, forest]) {
    await attach(OWNER, PLAN, asset.id)
    assert.deepEqual(
      await plansOf(db(), OWNER),
      new Map([
        [STOPPED_PLAN, house.id],
        [PLAN, asset.id],
      ]),
    )
  }
})

test('nothing but a scheduled placement buys an asset', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  await assert.rejects(attach(OWNER, SUBSCRIPTION, house.id), refused('not_a_placement'))
  assert.deepEqual(await plansOf(db(), OWNER), new Map())
})

test('what belongs to someone else is refused as what does not exist, and left as it is', async () => {
  const mine = await declare(OWNER, { name: 'House share' })
  const theirs = await declare(STRANGER, { name: 'House share' })
  await price(STRANGER, theirs.id, '12', '2026-02-20')
  await attach(STRANGER, THEIR_PLAN, theirs.id)
  await attach(OWNER, PLAN, mine.id)
  const before = [await list(STRANGER), await pricesOf(STRANGER, theirs.id)]

  for (const assetId of [theirs.id, MISSING]) {
    const gestures = {
      rename: () => inTransaction((tx) => renameAsset(tx, OWNER, assetId, 'Mine now')),
      price: () => price(OWNER, assetId, '1', '2026-02-21'),
      forget: () => forget(OWNER, assetId),
      attach: () => attach(OWNER, PLAN, assetId),
      prices: () => pricesOf(OWNER, assetId),
    }
    for (const [name, gesture] of Object.entries(gestures))
      await assert.rejects(gesture(), refused('asset_not_found'), name)
  }
  for (const commitmentId of [THEIR_PLAN, MISSING])
    await assert.rejects(attach(OWNER, commitmentId, mine.id), refused('commitment_not_found'))

  assert.deepEqual([await list(STRANGER), await pricesOf(STRANGER, theirs.id)], before)
  assert.deepEqual(await plansOf(db(), STRANGER), new Map([[THEIR_PLAN, theirs.id]]))
  assert.deepEqual(await plansOf(db(), OWNER), new Map([[PLAN, mine.id]]))
})

test('an asset is named by its id in capitals too', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  const loud = house.id.toUpperCase()
  await inTransaction((tx) => renameAsset(tx, OWNER, loud, 'Flat'))
  await price(OWNER, loud, '12', '2026-02-20')
  assert.equal((await pricesOf(OWNER, loud)).length, 1)
  await attach(OWNER, PLAN.toUpperCase(), loud)
  assert.deepEqual(await plansOf(db(), OWNER), new Map([[PLAN, house.id]]))
  await assert.rejects(forget(OWNER, loud), refused('asset_has_plans'))
})

test('the assets come by name, each with its instrument and its last price', async () => {
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  const coin = await declare(OWNER, {
    name: 'Coin',
    instrument: { kind: 'crypto', priceSource: 'coingecko', priceSourceRef: 'coin', name: 'Coin' },
  })
  const house = await declare(OWNER, { name: 'House share', nature: 'real_estate' })
  await declare(STRANGER, { name: 'Theirs', instrument: WORLD })
  await db()`
    insert into market.instrument_quote (instrument_id, price, currency, quoted_at, fetched_at)
    values (${world.instrumentId}, 512.5, 'EUR', now(), now())
  `
  const priced = await price(OWNER, house.id, '25.5', '2026-03-01')

  const [first, second, third, ...others] = await list(OWNER)
  assert.deepEqual(others, [])
  const quoted = { kind: 'security', symbol: null, isin: null, currency: 'EUR' }
  assert.deepEqual(first, {
    ...coin,
    instrument: {
      ...quoted,
      id: coin.instrumentId,
      kind: 'crypto',
      priceSource: 'coingecko',
      priceSourceRef: 'coin',
      name: 'Coin',
    },
    mass: 'crypto',
    price: null,
    held: false,
  })
  assert.deepEqual(second, {
    ...priced,
    instrument: null,
    mass: 'real_estate',
    price: '25.50000000',
    held: false,
  })
  assert.deepEqual(third, {
    ...world,
    instrument: { ...quoted, ...WORLD, id: world.instrumentId },
    mass: 'other',
    price: '512.50000000',
    held: false,
  })
})

test('an asset is held while some account has some of it left', async () => {
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  const heldOn = async (on?: string) => (await list(OWNER, on ? day(on) : TODAY))[0]?.held
  assert.equal(await heldOn(), false)
  await trade(db(), world.id, { quantity: 2 })
  assert.equal(await heldOn(), true)
  await trade(db(), world.id, { type: 'sell', quantity: 2, on: '2026-02-11' })
  assert.equal(await heldOn(), false)
  await trade(db(), world.id, { accountId: OTHER_BROKER, quantity: 0.00000001, on: '2026-02-12' })
  assert.equal(await heldOn(), true)
})

test('a purchase to come makes an asset held on its day, and a sale to come lets go of it on its own', async () => {
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  await trade(db(), world.id, { on: '2026-03-11' })
  await trade(db(), world.id, { type: 'sell', on: '2026-03-15' })
  for (const [on, held] of [
    ['2026-03-10', false],
    ['2026-03-11', true],
    ['2026-03-14', true],
    ['2026-03-15', false],
  ] as const)
    assert.equal((await list(OWNER, day(on)))[0]?.held, held, on)
})

/** What `run` sends to the database, the driver's own type lookup aside. */
async function queriesOf(run: () => Promise<unknown>): Promise<number> {
  const { options } = db()
  const { debug } = options
  let sent = 0
  options.debug = (_connection, query) => {
    if (!query.includes('pg_catalog.pg_type')) sent += 1
  }
  try {
    await run()
    return sent
  } finally {
    options.debug = debug
  }
}

test('listing ten times as many assets asks the database nothing more', async () => {
  const more = async (from: number, to: number) => {
    for (let n = from; n < to; n++) {
      const quoted = await declare(OWNER, {
        name: `Fund ${n}`,
        instrument: { ...WORLD, priceSourceRef: `F${n}` },
      })
      const byHand = await declare(OWNER, { name: `House ${n}` })
      for (const asset of [quoted, byHand]) await trade(db(), asset.id)
    }
  }
  await more(0, 2)
  const few = await queriesOf(() => list(OWNER))
  await more(2, 20)
  assert.equal((await list(OWNER)).length, 40)
  assert.equal(await queriesOf(() => list(OWNER)), few)
})

test('the prices of an asset come oldest first, whole or over a window, quoted or not', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  const other = await declare(OWNER, { name: 'Forest share' })
  // The last one is still to come: no price is left out for its day.
  const days = ['2026-01-05', '2026-01-31', '2026-02-01', '2026-02-28', '2999-01-01']
  for (const on of days.toReversed()) {
    await price(OWNER, house.id, on.slice(8), on)
    await price(OWNER, other.id, '999', on)
    await db()`
      insert into market.instrument_price (instrument_id, quoted_on, price)
      values (${world.instrumentId}, ${on}, ${on.slice(8)})
    `
  }
  const shown = (...of: string[]) => of.map((on) => ({ day: on, price: `${Number(on.slice(8))}.00000000` }))

  for (const asset of [house, world]) {
    const prices = (window?: Parameters<typeof assetPrices>[3]) => pricesOf(OWNER, asset.id, window)
    assert.deepEqual(await prices(), shown(...days), asset.name)
    const between = { from: day('2026-01-31'), to: day('2026-02-28') }
    assert.deepEqual(await prices(between), shown('2026-01-31', '2026-02-01', '2026-02-28'), asset.name)
    assert.deepEqual(await prices({ from: day('2027-01-01'), to: day('2027-12-31') }), [], asset.name)
    // The last days end on the latest price known, not on the day it is.
    assert.deepEqual(await prices({ lastDays: 30 }), shown('2999-01-01'), asset.name)
  }
  await db()`delete from investments.asset_price where quoted_on = '2999-01-01'`
  await db()`delete from market.instrument_price where quoted_on = '2999-01-01'`
  // The latest price of another asset says nothing of this one.
  await price(OWNER, other.id, '999', '2026-03-31')
  for (const asset of [house, world]) {
    const last = (lastDays: number) => pricesOf(OWNER, asset.id, { lastDays })
    assert.deepEqual(await last(28), shown('2026-02-01', '2026-02-28'), asset.name)
    assert.deepEqual(await last(29), shown('2026-01-31', '2026-02-01', '2026-02-28'), asset.name)
  }
})

test('an asset nobody priced has no price, over any window', async () => {
  const house = await declare(OWNER, { name: 'House share' })
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  for (const asset of [house, world])
    for (const window of [undefined, { lastDays: 366 }, { from: day('2026-01-01'), to: TODAY }])
      assert.deepEqual(await pricesOf(OWNER, asset.id, window), [])
})

test('the instruments a person follows are theirs alone, each once', async () => {
  const world = await declare(OWNER, { name: 'World', instrument: WORLD })
  const coin = await declare(OWNER, {
    name: 'Coin',
    instrument: { kind: 'crypto', priceSource: 'coingecko', priceSourceRef: 'coin', name: 'Coin' },
  })
  await declare(OWNER, { name: 'House share' })
  await trade(db(), world.id)
  const theirs = await declare(STRANGER, { name: 'Theirs', instrument: { ...WORLD, priceSourceRef: 'T.PA' } })
  assert.deepEqual(
    (await followedInstruments(db(), OWNER)).toSorted(),
    [world.instrumentId, coin.instrumentId].toSorted(),
  )
  assert.deepEqual(await followedInstruments(db(), STRANGER), [theirs.instrumentId])
  assert.deepEqual(await followedInstruments(db(), 'nobody'), [])
})

const pidOf = async (tx: Executor) => (await tx<[{ pid: number }]>`select pg_backend_pid() as pid`)[0].pid

/** The connection that waits for this one, once there is one. Fails when it takes too long, or once `done`. */
async function waiterOf(pid: number, done = () => false): Promise<number> {
  const started = performance.now()
  while (!done() && performance.now() - started < 5_000) {
    const [waiter] = await db()<{ pid: number }[]>`
      select pid from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid)) limit 1
    `
    if (waiter) return waiter.pid
  }
  assert.fail('nothing waited for it')
}

/** What `second` gives, started once `first` has written; `first` commits once it waits, or undoes it all. */
async function meanwhile<T>(
  first: (tx: Executor) => Promise<unknown>,
  second: (tx: Executor) => Promise<T>,
  { undone = false } = {},
): Promise<T> {
  const undoing = new Error('undone')
  let started: Promise<T> | undefined
  await inTransaction(async (tx) => {
    await first(tx)
    let ended = false
    started = inTransaction(second)
    // Awaited below: until then, a failure of the first one is the one to report.
    started.then(
      () => (ended = true),
      () => (ended = true),
    )
    await waiterOf(await pidOf(tx), () => ended)
    if (undone) throw undoing
  }).catch((error: unknown) => {
    if (error !== undoing) throw error
  })
  return (await started) ?? assert.fail('the second one never started')
}

const TIMEOUT = { timeout: 20_000 }

test(
  'two declarations of the same instrument at once give the same asset, whatever they name it',
  TIMEOUT,
  async () => {
    // Recorded before: recording it holds it, and the second one would wait there.
    const instrument = await inTransaction((tx) => upsertInstrument(tx, WORLD))
    for (const [userId, name] of [
      [OWNER, 'World'],
      [STRANGER, 'Monde'],
    ] as const) {
      let first: Asset | undefined
      const second = await meanwhile(
        async (tx) => {
          first = await declareAsset(tx, userId, { name: 'World', instrument })
        },
        (tx) => declareAsset(tx, userId, { name, instrument }),
      )
      assert.deepEqual(second, first)
      assert.deepEqual(await kept(userId), [first])
    }
  },
)

test('two declarations of the same name at once: the second one is refused', TIMEOUT, async () => {
  for (const instrument of [undefined, WORLD]) {
    await assert.rejects(
      meanwhile(
        (tx) => declareIn(tx, OWNER, { name: 'House share' }),
        (tx) => declareIn(tx, OWNER, { name: 'house SHARE', ...(instrument && { instrument }) }),
      ),
      refused('asset_exists'),
    )
    const [only, ...others] = await kept(OWNER)
    assert.deepEqual([only?.name, others], ['House share', []])
    await forget(OWNER, only!.id)
  }
})

test('a declaration that waited for one that was undone is recorded', TIMEOUT, async () => {
  const declared = await meanwhile(
    (tx) => declareIn(tx, OWNER, { name: 'World', instrument: WORLD }),
    (tx) => declareIn(tx, OWNER, { name: 'Monde', instrument: WORLD }),
    { undone: true },
  )
  assert.deepEqual(await kept(OWNER), [declared])
  assert.equal(declared.name, 'Monde')
})

test('an asset renamed while another one takes that name is refused', TIMEOUT, async () => {
  const house = await declare(OWNER, { name: 'House share' })
  await assert.rejects(
    meanwhile(
      (tx) => declareIn(tx, OWNER, { name: 'Flat' }),
      (tx) => renameAsset(tx, OWNER, house.id, 'Flat'),
    ),
    refused('asset_exists'),
  )
})

/** The gestures that name an asset: each holds it before it writes. */
const NAMING = {
  asset_has_operations: (tx: Executor, assetId: string) =>
    recordOperations(tx, OWNER, [
      {
        accountId: BROKER,
        assetId,
        type: 'buy',
        quantity: '1',
        amount: '100',
        operatedOn: day('2026-02-10'),
      },
    ]),
  asset_has_plans: (tx: Executor, assetId: string) => attachPlan(tx, OWNER, PLAN, assetId),
} satisfies Partial<Record<RefusalCode, (tx: Executor, assetId: string) => Promise<unknown>>>
const naming = Object.entries(NAMING) as [keyof typeof NAMING, (typeof NAMING)[keyof typeof NAMING]][]

test('an asset being named is waited for, then kept for what names it', TIMEOUT, async () => {
  for (const [code, name] of naming) {
    const asset = await declare(OWNER, { name: code })
    await assert.rejects(
      meanwhile(
        (tx) => name(tx, asset.id),
        (tx) => stopFollowing(tx, OWNER, asset.id),
      ),
      refused(code),
    )
  }
  assert.equal((await list(OWNER)).length, 2)
})

test(
  'what names an asset between the moment it is held to be forgotten and the count waits, then finds none',
  TIMEOUT,
  async () => {
    const unheld = (tx: Executor, assetId: string) => trade(tx, assetId)
    const missing = (error: unknown) => (error as { code?: string }).code === '23503'
    for (const [name, isRefused] of [
      [NAMING.asset_has_operations, refused('asset_not_found')],
      [NAMING.asset_has_plans, refused('asset_not_found')],
      // An image that served before this module holds nothing: the key stops it, and never the forgetting.
      [unheld, missing],
    ] as const) {
      const asset = await declare(OWNER, { name: 'House share' })
      let ended = false
      const { all } = await inTransaction(async (tx) => {
        // Nobody reads what a placement buys: the forgetting holds the asset and stops before it counts.
        await tx`lock table investments.plan in access exclusive mode`
        const forgetting = inTransaction((other) => stopFollowing(other, OWNER, asset.id))
        const holder = await waiterOf(await pidOf(tx))
        const both = [forgetting, inTransaction<unknown>((other) => name(other, asset.id))]
        const all = Promise.allSettled(both).finally(() => (ended = true))
        await waiterOf(holder, () => ended)
        return { all }
      })
      const [forgotten, named] = await all
      assert.equal(forgotten?.status, 'fulfilled')
      assert.ok(named?.status === 'rejected' && isRefused(named.reason))
    }
    assert.deepEqual(await kept(OWNER), [])
    assert.deepEqual(await plansOf(db(), OWNER), new Map())
  },
)

test('two prices typed at once are written one after the other', TIMEOUT, async () => {
  const house = await declare(OWNER, { name: 'House share' })
  const typed = (amount: string, on: string) => (tx: Executor) =>
    setManualPrice(tx, OWNER, house.id, { price: amount, on: day(on) })
  const last = await meanwhile(typed('105', '2026-02-20'), typed('110', '2026-03-01'))
  assert.equal(last.manualPrice, '110.00000000')
  // The older one waited, and is compared with the one written meanwhile.
  const older = await meanwhile(typed('120', '2026-03-05'), typed('115', '2026-03-04'))
  assert.equal(older.manualPrice, '120.00000000')
  assert.equal((await pricesOf(OWNER, house.id)).length, 4)
})
