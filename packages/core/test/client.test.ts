import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import type { TransactionSql } from 'postgres'
import { closeDb, db } from '../src/db/client.ts'

after(closeDb)

const UNDO = new Error('undo')

/** Runs `work` in a transaction that is always rolled back: the schemas it creates never stay. */
async function undone(work: (tx: TransactionSql) => Promise<void>): Promise<void> {
  await db()
    .begin(async (tx) => {
      await work(tx)
      throw UNDO
    })
    .catch((error) => {
      if (error !== UNDO) throw error
    })
}

test('a table moved to the schema of a module is still found by its bare name', () =>
  undone(async (tx) => {
    await tx`create table search_path_probe (id integer)`
    await tx`insert into search_path_probe values (1)`
    await tx`create schema if not exists business`
    await tx`alter table search_path_probe set schema business`

    const rows = await tx`select id from search_path_probe`

    assert.deepEqual([...rows], [{ id: 1 }])
  }))

test('a table created without a schema goes to public, whatever schemas exist', () =>
  undone(async (tx) => {
    await tx`create schema if not exists ledger`
    await tx`create table search_path_probe (id integer)`

    const rows = await tx`select schemaname from pg_tables where tablename = 'search_path_probe'`

    assert.deepEqual([...rows], [{ schemaname: 'public' }])
  }))
