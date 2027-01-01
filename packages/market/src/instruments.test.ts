import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { instruments, type NewInstrument, upsertInstrument } from './instruments.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

beforeEach(async () => {
  await db()`delete from market.instrument`
})
after(closeDb)

const WORLD: NewInstrument = {
  kind: 'fund',
  priceSource: 'yahoo',
  priceSourceRef: 'WRLD.PA',
}

test('an instrument is stored once, and a second declaration changes nothing', async () => {
  const first = await upsertInstrument(db(), WORLD)
  const second = await upsertInstrument(db(), { ...WORLD, kind: 'security', symbol: 'W' })

  assert.deepEqual(first, {
    id: first.id,
    kind: 'fund',
    priceSource: 'yahoo',
    priceSourceRef: 'WRLD.PA',
    name: 'WRLD.PA',
    symbol: null,
    isin: null,
    currency: 'EUR',
  })
  assert.deepEqual(second, first)
})

test('an instrument is called by its reference until its source names it, whatever it is declared as', async () => {
  const named = await upsertInstrument(db(), { ...WORLD, name: 'My tracker' })
  const coin = await upsertInstrument(db(), {
    kind: 'crypto',
    priceSource: 'coingecko',
    priceSourceRef: 'bitcoin',
    name: 'Bitcoin',
  })
  assert.deepEqual([named.name, coin.name], ['WRLD.PA', 'bitcoin'])
})

test('a pair of currencies is called by its two codes', async () => {
  const pair = await upsertInstrument(db(), { ...WORLD, kind: 'currency', priceSourceRef: 'USDEUR=X' })
  assert.equal(pair.name, 'USD/EUR')
  // Only the whole reference makes a pair.
  const other = await upsertInstrument(db(), { ...WORLD, priceSourceRef: 'XUSDEUR=X' })
  assert.equal(other.name, 'XUSDEUR=X')
})

test('what an instrument is declared with is stored, the rest left out', async () => {
  const given = { ...WORLD, symbol: 'WRLD', isin: 'LU1681043599', currency: 'USD', id: 'mine', note: 'x' }
  const stored = await upsertInstrument(db(), given)
  assert.deepEqual([stored.symbol, stored.isin, stored.currency], ['WRLD', 'LU1681043599', 'USD'])
  assert.notEqual(stored.id, 'mine')
})

test('the same reference at two sources is two instruments', async () => {
  const quoted = await upsertInstrument(db(), WORLD)
  const coin = await upsertInstrument(db(), { ...WORLD, priceSource: 'coingecko' })
  assert.notEqual(coin.id, quoted.id)
})

test('a kind or a source that does not exist is refused, and nothing is stored', async () => {
  // As the web hands them over: read from a hidden field, whatever it holds.
  const raw = { kind: 'index', priceSource: 'bloomberg' } as unknown as NewInstrument
  for (const wrong of [
    { ...WORLD, kind: raw.kind },
    { ...WORLD, priceSource: raw.priceSource },
  ])
    await assert.rejects(
      upsertInstrument(db(), wrong),
      (error) => error instanceof Refusal && error.code === 'invalid_input',
    )
  assert.deepEqual([...(await db()`select id from market.instrument`)], [])
})

test('instruments are read by their ids, unknown ones left out', async () => {
  const world = await upsertInstrument(db(), WORLD)
  await upsertInstrument(db(), { ...WORLD, priceSourceRef: 'ACME' })

  assert.deepEqual(
    [...(await instruments(db(), [world.id, '00000000-0000-0000-0000-000000000000']))],
    [world],
  )
  assert.deepEqual(await instruments(db(), []), [])
})
