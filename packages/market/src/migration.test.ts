import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { closeDb, db } from '@abacus/platform'
import { packageDatabaseUrl } from '@abacus/test-harness/database'

// A database of its own, stopped where 0036 finds it: the package's is already past it.
const packageUrl = process.env.DATABASE_URL ?? ''
const ownUrl = packageDatabaseUrl(process.env.TEST_DATABASE_URL ?? '', 'market_migration')
const ownName = new URL(ownUrl).pathname.slice(1)

const MIGRATION = '0036_market.sql'
const folder = new URL('../../../migrations/', import.meta.url)
const apply = (file: string) =>
  db()
    .unsafe(readFileSync(new URL(file, folder), 'utf8'))
    .simple()

async function connectTo(url: string): Promise<void> {
  await closeDb()
  process.env.DATABASE_URL = url
}

before(async () => {
  await db().unsafe(`drop database if exists "${ownName}"`)
  await db().unsafe(`create database "${ownName}"`)
  await connectTo(ownUrl)
  for (const extension of ['vector', 'pg_trgm', 'unaccent'])
    await db().unsafe(`create extension ${extension}`)
  const earlier = readdirSync(folder).filter((file) => file.endsWith('.sql') && file < MIGRATION)
  for (const file of earlier.sort()) await apply(file)
})

after(async () => {
  await connectTo(packageUrl)
  await db().unsafe(`drop database if exists "${ownName}"`)
  await closeDb()
})

test('a held share and an exchange pair keep their prices, and the holding still points at its share', async () => {
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('holder', 'holder', 'holder@test.local', true)
  `
  await db()`
    insert into instrument (kind, price_source, price_source_ref, name, symbol, isin, currency)
    values ('equity', 'yahoo', 'ACME', 'Acme Corporation', 'ACME', 'US0000000001', 'USD'),
           ('currency', 'yahoo', 'USDEUR=X', 'USD/EUR', 'USD', null, 'EUR')
  `
  await db()`
    insert into instrument_price (instrument_id, quoted_on, price)
    select id, day::date, 0.12345678 from instrument, unnest(array['2026-08-20', '2026-08-21']) as day
  `
  await db()`
    insert into instrument_quote (instrument_id, price, currency, quoted_at, fetched_at, market_open)
    select id, 154.8, 'EUR', '2026-08-21T15:35:00.123456Z', '2026-08-21T16:00:00.654321Z', false
    from instrument where kind = 'equity'
  `
  await db()`
    insert into asset (user_id, name, instrument_id) select 'holder', 'Acme', id from instrument where kind = 'equity'
  `
  // As text: a Date would drop the microseconds. No schema is named, as in packages/core.
  const stored = async () => ({
    instruments: [...(await db()`select i::text as row from instrument i order by id`)],
    prices: [
      ...(await db()`select p::text as row from instrument_price p order by instrument_id, quoted_on`),
    ],
    quotes: [...(await db()`select q::text as row from instrument_quote q`)],
    held: [
      ...(await db()`
        select a.name, i.price_source_ref, q.price
        from asset a
        join instrument i on i.id = a.instrument_id
        join instrument_quote q on q.instrument_id = i.id
      `),
    ],
  })
  const before = await stored()
  assert.deepEqual(
    [before.instruments.length, before.prices.length, before.quotes.length, before.held.length],
    [2, 4, 1, 1],
  )

  await apply(MIGRATION)

  assert.deepEqual(await stored(), before)
  assert.deepEqual(
    [
      ...(await db()`select schemaname, tablename from pg_tables where tablename like 'instrument%' order by 2`),
    ],
    ['instrument', 'instrument_price', 'instrument_quote'].map((tablename) => ({
      schemaname: 'market',
      tablename,
    })),
  )
  await assert.rejects(
    db()`insert into asset (user_id, name, instrument_id) values ('holder', 'Ghost', gen_random_uuid())`,
    { code: '23503' },
  )
})
