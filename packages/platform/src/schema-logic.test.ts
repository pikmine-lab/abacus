import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import { closeDb, db, inTransaction, SCHEMAS, type Transaction } from './database.ts'
import { schemaLogic } from './schema-logic.ts'

after(closeDb)

const UNDO = new Error('undo')

/** The rules the database keeps until packages/core stops relying on them. */
const { schemaLogic: waiting } = JSON.parse(
  readFileSync(new URL('../../../architecture/legacy.json', import.meta.url), 'utf8'),
) as { schemaLogic: string[] }
const KEPT = waiting.map((logic) => `logic_in_schema: ${logic}`)

/** What the check finds beyond that once `script` has run on the migrated schema, then rolled back. */
async function logicAfter(script: string): Promise<string[]> {
  let found: string[] = []
  await inTransaction(async (tx: Transaction) => {
    await tx.unsafe(script).simple()
    found = (await schemaLogic(tx)).filter((logic) => !KEPT.includes(logic))
    throw UNDO
  }).catch((error) => {
    if (error !== UNDO) throw error
  })
  return found
}

test('the schemas of the migrated modules hold structure, and only the logic still listed as waiting', async () => {
  assert.deepEqual(await schemaLogic(db()), KEPT)
})

test('a CHECK is logic, on a table as on a domain', async () => {
  assert.deepEqual(
    await logicAfter(`
      create table identity.probe (amount integer constraint probe_positive check (amount > 0));
      create domain identity.positive as integer constraint positive_only check (value > 0);
    `),
    [
      'logic_in_schema: identity.positive has the CHECK positive_only',
      'logic_in_schema: identity.probe has the CHECK probe_positive',
    ],
  )
})

test('a CHECK that follows its table from public to the schema of a module is found there', async () => {
  assert.deepEqual(
    await logicAfter(`
      create table public.probe (amount integer constraint probe_positive check (amount > 0));
      alter table public.probe set schema identity;
    `),
    ['logic_in_schema: identity.probe has the CHECK probe_positive'],
  )
})

test('a generated column is logic', async () => {
  assert.deepEqual(
    await logicAfter(`
      create table identity.probe (net integer, gross integer generated always as (net * 2) stored);
    `),
    ['logic_in_schema: identity.probe has the generated column gross'],
  )
})

test('a view is logic, materialized or not', async () => {
  assert.deepEqual(
    await logicAfter(`
      create view identity.probe as select 1 as one;
      create materialized view identity.stored_probe as select 1 as one;
    `),
    ['logic_in_schema: identity.probe is a view', 'logic_in_schema: identity.stored_probe is a view'],
  )
})

test('a function and the trigger that calls it are logic', async () => {
  assert.deepEqual(
    await logicAfter(`
      create table identity.probe (id integer);
      create function identity.refuse() returns trigger language plpgsql as 'begin return null; end';
      create trigger probe_refuse before insert on identity.probe
        for each row execute function identity.refuse();
    `),
    [
      'logic_in_schema: identity.probe has the trigger probe_refuse',
      'logic_in_schema: identity.refuse is a function',
    ],
  )
})

test('structure is not logic: keys, uniqueness, foreign keys, not null, defaults, identity columns', async () => {
  assert.deepEqual(
    await logicAfter(`
      create table identity.probe (id integer generated always as identity primary key);
      create table identity.probe_line (
        probe_id integer not null references identity.probe (id) on delete cascade,
        position integer not null default 0,
        noted_at timestamptz not null default now(),
        unique (probe_id, position)
      );
      create index on identity.probe_line (noted_at);
    `),
    [],
  )
})

test('public, where the tables of no module yet still are, is not checked', async () => {
  assert.deepEqual(await logicAfter('create table public.probe (amount integer check (amount > 0))'), [])
})

test('a schema the connection does not list is checked too', async () => {
  assert.deepEqual(
    await logicAfter('create schema forgotten; create view forgotten.probe as select 1 as one'),
    ['logic_in_schema: forgotten.probe is a view'],
  )
})

test('a database without any module fails instead of passing for a clean one', async () => {
  const modules = SCHEMAS.filter((schema) => schema !== 'public')
  await assert.rejects(
    logicAfter(`
      set local client_min_messages = warning;
      drop schema if exists ${modules.join(', ')} cascade;
    `),
    /no schema of a module/,
  )
})
