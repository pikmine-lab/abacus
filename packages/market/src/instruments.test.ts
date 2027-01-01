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

test('an ISIN is kept in capitals and without spaces around it', async () => {
  // Digits only after the country, a check digit of zero, letters inside.
  const good = ['US0378331005', 'LU1681043599', 'FR0010315770', 'IE00B4L5Y983', 'AU0000XVGZA3']
  for (const [n, isin] of [...good, ' lu1681043599\n'].entries()) {
    const stored = await upsertInstrument(db(), { ...WORLD, priceSourceRef: `GOOD${n}`, isin })
    assert.equal(stored.isin, isin.trim().toUpperCase())
    const [row] = await db()`select isin from market.instrument where id = ${stored.id}`
    assert.equal(row?.isin, stored.isin)
  }
})

const MALFORMED = [
  'my own words',
  '',
  'LU168104359',
  'LU16810435999',
  '121681043596',
  'LU16810-3599',
  'LU 168104359',
  'LU168104359A',
  // The shape of one, with a wrong check digit, then two digits swapped.
  'LU1681043598',
  'LU6181043599',
]

test('a malformed ISIN is not kept, and the instrument is stored without it', async () => {
  for (const [n, isin] of MALFORMED.entries()) {
    const stored = await upsertInstrument(db(), { ...WORLD, priceSourceRef: `BAD${n}`, isin })
    assert.equal(stored.isin, null, isin)
    const [row] = await db()`select isin from market.instrument where id = ${stored.id}`
    assert.equal(row?.isin, null, isin)
  }
})

test('the first ISIN stays, whatever a second declaration says', async () => {
  const first = await upsertInstrument(db(), { ...WORLD, isin: 'LU1681043599' })
  for (const isin of ['my own words', 'US0378331005', null])
    assert.deepEqual(await upsertInstrument(db(), { ...WORLD, isin }), first)
})

test('an ISIN already stored is read in its form, a malformed one left out', async () => {
  const { id } = await upsertInstrument(db(), WORLD)
  const cases = [
    ['LU1681043599', 'LU1681043599'],
    [' lu1681043599 ', 'LU1681043599'],
    ...MALFORMED.map((isin) => [isin, null]),
  ] as const
  for (const [kept, expected] of cases) {
    await db()`update market.instrument set isin = ${kept} where id = ${id}`
    const [read] = await instruments(db(), [id])
    assert.equal(read?.isin, expected, String(kept))
    const declared = await upsertInstrument(db(), WORLD)
    assert.equal(declared.isin, expected, String(kept))
    // Reading and declaring again leave the row as it is.
    const [row] = await db()`select isin from market.instrument where id = ${id}`
    assert.equal(row?.isin, kept)
  }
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
