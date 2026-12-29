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
  name: 'Amundi MSCI World',
}

test('an instrument is stored once, and the first declaration keeps its name and its kind', async () => {
  const first = await upsertInstrument(db(), WORLD)
  const second = await upsertInstrument(db(), { ...WORLD, kind: 'security', name: 'My tracker', symbol: 'W' })

  assert.deepEqual(first, {
    id: first.id,
    kind: 'fund',
    priceSource: 'yahoo',
    priceSourceRef: 'WRLD.PA',
    name: 'Amundi MSCI World',
    symbol: null,
    isin: null,
    currency: 'EUR',
  })
  assert.deepEqual(second, first)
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
  await upsertInstrument(db(), { ...WORLD, priceSourceRef: 'ACME', name: 'Acme' })

  assert.deepEqual(
    [...(await instruments(db(), [world.id, '00000000-0000-0000-0000-000000000000']))],
    [world],
  )
  assert.deepEqual(await instruments(db(), []), [])
})
