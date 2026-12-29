import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { packageDatabaseUrl } from '@abacus/test-harness/database'
import { closeDb, db } from './database.ts'
import { migrate } from './migrate.ts'

// An empty database of its own: the package's is already migrated when a test starts.
const packageUrl = process.env.DATABASE_URL ?? ''
const emptyUrl = packageDatabaseUrl(process.env.TEST_DATABASE_URL ?? '', 'platform_migrate')
const emptyName = new URL(emptyUrl).pathname.slice(1)

async function connectTo(url: string): Promise<void> {
  await closeDb()
  process.env.DATABASE_URL = url
}

before(async () => {
  await db().unsafe(`drop database if exists "${emptyName}"`)
  await db().unsafe(`create database "${emptyName}"`)
  await connectTo(emptyUrl)
  for (const extension of ['vector', 'pg_trgm', 'unaccent'])
    await db().unsafe(`create extension ${extension}`)
})

after(async () => {
  await connectTo(packageUrl)
  await db().unsafe(`drop database if exists "${emptyName}"`)
  await closeDb()
})

test('an empty database receives every migration in order, and a migrated one none', async () => {
  const folder = new URL('../../../migrations/', import.meta.url)
  const migrations = readdirSync(folder).filter((file) => file.endsWith('.sql'))

  assert.deepEqual(await migrate(), migrations.sort())
  assert.deepEqual(await migrate(), [])
})
