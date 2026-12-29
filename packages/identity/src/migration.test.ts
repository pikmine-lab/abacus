import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { closeDb, db } from '@abacus/platform'
import { packageDatabaseUrl } from '@abacus/test-harness/database'

// A database of its own, stopped where 0035 finds it: the package's is already past it.
const packageUrl = process.env.DATABASE_URL ?? ''
const ownUrl = packageDatabaseUrl(process.env.TEST_DATABASE_URL ?? '', 'identity_migration')
const ownName = new URL(ownUrl).pathname.slice(1)

const MIGRATION = '0035_identity.sql'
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

test('every preference settled before the move is kept, and nobody gets a time zone', async () => {
  await db()`
    insert into auth_user (id, name, email, "emailVerified")
    select id, id, id || '@test.local', true from unnest(array['chosen', 'untouched', 'absent']) as id
  `
  await db()`
    insert into user_preference (user_id, reading, ranking_view, language, updated_at)
    values ('chosen', 'accrual', 'bars', 'en', '2026-01-31T22:59:59.123456Z')
  `
  await db()`insert into user_preference (user_id) values ('untouched')`
  // As text: a Date would drop the microseconds of updated_at.
  const settled = () =>
    db()`
      select user_id, reading, ranking_view, language, updated_at::text
      from user_preference order by user_id
    `
  const before = [...(await settled())]
  assert.equal(before.length, 2)

  await apply(MIGRATION)

  assert.deepEqual([...(await settled())], before)
  assert.deepEqual(
    [...(await db()`select user_id, time_zone from identity.user_preference order by user_id`)],
    [
      { userId: 'chosen', timeZone: null },
      { userId: 'untouched', timeZone: null },
    ],
  )
  assert.deepEqual(
    [...(await db()`select schemaname from pg_tables where tablename = 'user_preference'`)],
    [{ schemaname: 'identity' }],
  )
})
