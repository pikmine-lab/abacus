import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { type Asset, assetsOf } from '@abacus/investments'
import { instruments } from '@abacus/market'
import { closeDb, db, inTransaction, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { assetIdOf, assetRef } from './asset.shared.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user, market.instrument cascade`
  })

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
})
after(async () => {
  await empty()
  await closeDb()
})

const SOME_ID = '0B9A5C1E-7C1B-4F0B-9B57-0D1C6E2F3A4B'

const WORLD = {
  kind: 'fund',
  priceSource: 'yahoo',
  priceSourceRef: 'WRLD.PA',
  name: 'Amundi MSCI World',
  isin: 'FR0000000001',
} as const

const assetsHeldBy = async (userId: string): Promise<Asset[]> => [...(await assetsOf(db(), userId))]
const idOf = (userId: string, said: Parameters<typeof assetIdOf>[2]) =>
  inTransaction((tx) => assetIdOf(tx, userId, said))

test('an asset is said by its id, or by what its source knows it by, without the spaces around', () => {
  assert.deepEqual(assetRef.parse({ id: SOME_ID }), { id: SOME_ID })
  const said = { name: ' World ', instrument: { ...WORLD, priceSourceRef: ' WRLD.PA ' } }
  assert.deepEqual(assetRef.parse(said), { name: 'World', instrument: WORLD })
  const { isin: _, ...withoutIsin } = WORLD
  for (const instrument of [withoutIsin, { ...WORLD, isin: null }])
    assert.deepEqual(assetRef.parse({ name: 'World', instrument }), { name: 'World', instrument })
})

test('an exchange pair, a blank reference, and half of an asset are refused', () => {
  for (const said of [
    { name: 'Dollar', instrument: { ...WORLD, kind: 'currency' } },
    { name: 'World', instrument: { ...WORLD, kind: 'bond' } },
    { name: 'World', instrument: { ...WORLD, priceSource: 'other' } },
    { name: 'World', instrument: { ...WORLD, priceSourceRef: '' } },
    { name: 'World', instrument: { ...WORLD, priceSourceRef: '  ' } },
    { name: '  ', instrument: WORLD },
    { name: 'World' },
    { instrument: WORLD },
    { id: 'World' },
    {},
  ])
    assert.equal(assetRef.safeParse(said).success, false, JSON.stringify(said))
})

test('an id is given back as it is: whoever uses it says whether it is the person’s', async () => {
  assert.equal(await idOf('first', { id: SOME_ID }), SOME_ID)
  assert.deepEqual(await assetsHeldBy('first'), [])
})

test('an instrument is declared on the way, once for each person, with all that was said of it', async () => {
  const mine = await idOf('first', { name: 'World', instrument: WORLD })
  const theirs = await idOf('second', { name: 'Monde', instrument: WORLD })
  assert.equal(await idOf('first', { name: 'Monde', instrument: WORLD }), mine)

  const [asset, ...others] = await assetsHeldBy('first')
  assert.deepEqual([asset?.id, asset?.name, others], [mine, 'World', []])
  assert.deepEqual(
    (await assetsHeldBy('second')).map(({ id, instrumentId }) => ({ id, instrumentId })),
    [{ id: theirs, instrumentId: asset?.instrumentId }],
  )
  const instrumentId = asset?.instrumentId ?? assert.fail('it is not quoted')
  const [instrument] = await instruments(db(), [instrumentId])
  assert.deepEqual(instrument, { ...WORLD, id: instrumentId, name: 'WRLD.PA', symbol: null, currency: 'EUR' })
})

test('a name already given is refused, and the gesture leaves no asset behind', async () => {
  await idOf('first', { name: 'World', instrument: WORLD })
  const other = { name: 'world', instrument: { ...WORLD, priceSourceRef: 'OTHER.PA' } }
  await assert.rejects(
    idOf('first', other),
    (error) => error instanceof Refusal && error.code === 'asset_exists',
  )
  await assert.rejects(
    inTransaction(async (tx) => {
      await assetIdOf(tx, 'first', { ...other, name: 'Other' })
      throw new Refusal('bad_amount', 'Refused once the asset was there')
    }),
    (error) => error instanceof Refusal && error.code === 'bad_amount',
  )
  assert.equal((await assetsHeldBy('first')).length, 1)
})
