import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { assetPrices, listAssets } from '@abacus/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  createAccount,
  createInvestmentPlan,
  declareAsset,
  Refusal,
  type RefusalCode,
  recordOperations,
  renameAsset,
  setAssetPrice,
  stopFollowing,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
    await tx`delete from market.instrument`
  })

let person: Context
let stranger: Context

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const NOBODY = '0b9a5c1e-7c1b-4f0b-9b57-0d1c6e2f3a4b'

const WORLD = {
  kind: 'fund',
  priceSource: 'yahoo',
  priceSourceRef: 'WRLD.PA',
  name: 'Amundi MSCI World',
} as const

const declared = async (...said: Parameters<typeof declareAsset>) => (await declareAsset(...said)).asset
const held = ({ userId, today }: Context) => listAssets(db(), userId, today)
const named = async (who: Context) => (await held(who)).map(({ name }) => name)

/** Everything the assets and their prices are made of, one text per row. */
const kept = async () => {
  const rows = await db()<{ row: string }[]>`
    select i::text as row from market.instrument i
    union all select a::text from investments.asset a
    union all select p::text from investments.asset_price p
    union all select l::text from investments.plan l
    order by 1
  `
  return rows.map(({ row }) => row)
}

/** Refused with this code, and nothing is written, not even on the way. */
async function refusedWhole(code: RefusalCode, gesture: () => Promise<unknown>) {
  const before = await kept()
  await assert.rejects(gesture(), refusal(code))
  assert.deepEqual(await kept(), before)
}

test('an asset no source quotes is declared with its nature, or without one', async () => {
  const house = await declared(person, { name: ' House share ', nature: 'real_estate' })
  const { id, ...rest } = house
  assert.deepEqual(rest, { name: 'House share', instrumentId: null, nature: 'real_estate', manual: null })
  assert.equal((await declared(person, { name: 'Wine' })).nature, 'other')

  assert.deepEqual(
    (await held(person)).map((asset) => [asset.id === id, asset.name, asset.mass]),
    [
      [true, 'House share', 'real_estate'],
      [false, 'Wine', 'other'],
    ],
  )
  assert.deepEqual(await held(stranger), [])
})

test('a malformed ISIN is left out, and refuses neither a declaration nor an operation', async () => {
  const { id: accountId } = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const refused: string[] = []
  for (const [n, isin] of ['', '   ', 'x'.repeat(201), 'x'.repeat(10_000)].entries()) {
    const found = (priceSourceRef: string) => ({
      name: priceSourceRef,
      instrument: { ...WORLD, priceSourceRef, isin },
    })
    const bought = { type: 'buy', quantity: '1', amount: '10', operatedOn: '2026-01-10' } as const
    await declareAsset(person, found(`WATCHED${n}`)).catch(() => refused.push(`declared ${n}`))
    await recordOperations(person, {
      operations: [{ accountId, asset: found(`BOUGHT${n}`), ...bought }],
    }).catch(() => refused.push(`recorded ${n}`))
  }
  assert.deepEqual(refused, [])
  const isins = (await held(person)).map(({ instrument }) => instrument?.isin)
  assert.deepEqual(isins, Array(8).fill(null))

  const endless = { ...WORLD, isin: 'x'.repeat(10_001) }
  await refusedWhole('invalid_input', () => declareAsset(person, { name: 'Endless', instrument: endless }))
})

test('two people who hold the same fund share one instrument, under their own names', async () => {
  const mine = await declared(person, { name: 'Monde', instrument: WORLD })
  const theirs = await declared(stranger, { name: 'World ETF', instrument: { ...WORLD, name: 'Mine' } })
  assert.notEqual(mine.id, theirs.id)
  assert.deepEqual([mine.name, mine.nature, mine.manual], ['Monde', null, null])
  assert.equal(theirs.name, 'World ETF')
  assert.ok(mine.instrumentId)
  assert.equal(theirs.instrumentId, mine.instrumentId)
})

test('an instrument already held is that asset, whatever it is called this time', async () => {
  const first = await declared(person, { name: 'World', instrument: WORLD })
  assert.deepEqual(await declared(person, { name: 'World again', instrument: WORLD }), first)
  assert.deepEqual(await named(person), ['World'])
})

test('a declaration refused leaves nothing, not even the instrument it found', async () => {
  await declared(person, { name: 'World' })
  await refusedWhole('asset_exists', () => declareAsset(person, { name: 'world', instrument: WORLD }))
  await refusedWhole('asset_exists', () => declareAsset(person, { name: 'WORLD' }))
  await refusedWhole('nature_comes_from_source', () =>
    declareAsset(person, { name: 'Other', instrument: WORLD, nature: 'fund' }),
  )
  await refusedWhole('invalid_input', () => declareAsset(person, { name: '  ' }))
  await refusedWhole('invalid_input', () =>
    declareAsset(person, { name: 'Dollar', instrument: { ...WORLD, kind: 'currency' as 'fund' } }),
  )
  // The name is taken by someone else, which is nobody's business.
  assert.equal((await declared(stranger, { name: 'World' })).name, 'World')
})

test('an asset is renamed, and what quotes it keeps its own name', async () => {
  const { id, ...rest } = await declared(person, { name: 'World', instrument: WORLD })
  const { asset } = await renameAsset(person, { id, name: ' Monde ' })
  assert.deepEqual(asset, { ...rest, id, name: 'Monde' })
  assert.deepEqual(
    (await held(person)).map(({ name, instrument }) => [name, instrument?.name]),
    [['Monde', 'WRLD.PA']],
  )
})

test('a name already given, a blank one, and the asset of someone else are refused', async () => {
  const { id } = await declared(person, { name: 'World' })
  await declared(person, { name: 'House share' })
  await refusedWhole('asset_exists', () => renameAsset(person, { id, name: 'house SHARE' }))
  await refusedWhole('invalid_input', () => renameAsset(person, { id, name: ' ' }))
  await refusedWhole('asset_not_found', () => renameAsset(stranger, { id, name: 'Mine' }))
  await refusedWhole('asset_not_found', () => renameAsset(person, { id: NOBODY, name: 'Mine' }))
  // Its own name, in another case, is not taken.
  assert.equal((await renameAsset(person, { id, name: 'WORLD' })).asset.name, 'WORLD')
})

test('a price typed by hand is kept to eight decimals, in euros, on its day', async () => {
  const { id } = await declared(person, { name: 'House share' })
  const { asset } = await setAssetPrice(person, { id, price: '203.123456789', on: '2026-03-01' })
  assert.deepEqual(asset.manual, {
    price: { amount: '203.12345679', currency: 'EUR' },
    on: '2026-03-01',
  })
  // What is worth nothing has a price too.
  const worthless = await setAssetPrice(person, { id, price: '0', on: '2026-03-01' })
  assert.deepEqual(worthless.asset.manual?.price, { amount: '0.00000000', currency: 'EUR' })
})

test('an older price joins the past ones, and the answer shows the latest', async () => {
  const { id } = await declared(person, { name: 'House share' })
  await setAssetPrice(person, { id, price: '200', on: '2026-03-01' })
  const { asset } = await setAssetPrice(person, { id, price: '180', on: '2026-01-01' })
  assert.deepEqual(asset.manual, { price: { amount: '200.00000000', currency: 'EUR' }, on: '2026-03-01' })
  assert.deepEqual(
    [...(await assetPrices(db(), person.userId, id))],
    [
      { day: '2026-01-01', price: '180.00000000' },
      { day: '2026-03-01', price: '200.00000000' },
    ],
  )
})

test('what is not a price, not a day, quoted or not theirs takes no price by hand', async () => {
  const { id } = await declared(person, { name: 'House share' })
  const quoted = await declared(person, { name: 'World', instrument: WORLD })
  const on = '2026-03-01'
  for (const price of ['-1', '1,5', 'x', '', '1e3', '10000000000', '9'.repeat(300)])
    await refusedWhole('bad_amount', () => setAssetPrice(person, { id, price, on }))
  await refusedWhole('bad_day', () => setAssetPrice(person, { id, price: '1', on: '2026-02-30' }))
  await refusedWhole('asset_is_quoted', () => setAssetPrice(person, { id: quoted.id, price: '1', on }))
  await refusedWhole('asset_not_found', () => setAssetPrice(stranger, { id, price: '1', on }))
  // Of two faults, the price is told first, whoever the asset belongs to.
  await refusedWhole('bad_amount', () => setAssetPrice(stranger, { id, price: '-1', on }))
})

test('an asset only followed is forgotten, with its prices and not its instrument', async () => {
  const { id } = await declared(person, { name: 'House share' })
  await setAssetPrice(person, { id, price: '200', on: '2026-03-01' })
  const quoted = await declared(person, { name: 'World', instrument: WORLD })
  await declared(stranger, { name: 'Theirs', instrument: WORLD })

  await refusedWhole('asset_not_found', () => stopFollowing(stranger, { id }))
  assert.equal(await stopFollowing(person, { id }), undefined)
  await stopFollowing(person, { id: quoted.id })
  assert.deepEqual(await held(person), [])
  assert.deepEqual(
    (await held(stranger)).map(({ name, instrument }) => [name, instrument?.priceSourceRef]),
    [['Theirs', 'WRLD.PA']],
  )
  assert.equal((await db()`select from investments.asset_price`).length, 0)
  await refusedWhole('asset_not_found', () => stopFollowing(person, { id }))
})

test('an asset something happened on, or that a placement buys, is not forgotten', async () => {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const traded = await declared(person, { name: 'House share' })
  const bought = await declared(person, { name: 'World', instrument: WORLD })
  const dividend = {
    accountId: broker.id,
    asset: { id: traded.id },
    type: 'dividend',
    amount: '5',
    operatedOn: '2026-01-10',
  } as const
  await recordOperations(person, { operations: [dividend] })
  const { commitment } = await createInvestmentPlan(person, {
    label: 'Savings plan',
    accountId: checking.id,
    targetAccountId: broker.id,
    asset: { id: bought.id },
    amount: '100',
    periodUnit: 'month',
    firstDueOn: '2026-02-01',
  })

  await refusedWhole('asset_has_operations', () => stopFollowing(person, { id: traded.id }))
  await refusedWhole('asset_has_plans', () => stopFollowing(person, { id: bought.id }))

  // The image before this one only writes on the commitment what it buys.
  await db()`delete from investments.plan where commitment_id = ${commitment.id}`
  await assert.rejects(stopFollowing(person, { id: bought.id }), refusal('asset_has_plans'))
  // Someone else's placement is not looked at.
  const theirs = await declared(stranger, { name: 'World', instrument: WORLD })
  await stopFollowing(stranger, { id: theirs.id })
  assert.equal((await db()`select from investments.plan`).length, 0)
})
