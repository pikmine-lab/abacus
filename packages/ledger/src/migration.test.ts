import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { after, before, beforeEach, test } from 'node:test'
import { closeDb, db, type Executor, inTransaction, type Transaction } from '@abacus/platform'
import { packageDatabaseUrl } from '@abacus/test-harness/database'

// A database of its own, stopped where 0037 finds it: the package's is already past it.
const packageUrl = process.env.DATABASE_URL ?? ''
const ownUrl = packageDatabaseUrl(process.env.TEST_DATABASE_URL ?? '', 'ledger_migration')
const ownName = new URL(ownUrl).pathname.slice(1)

const MIGRATION = '0037_ledger.sql'
const folder = new URL('../../../migrations/', import.meta.url)
const read = (file: string) => readFileSync(new URL(file, folder), 'utf8')
const SCRIPT = read(MIGRATION)
const TABLES = [
  'account',
  'actor',
  'actor_alias',
  'balance_check',
  'card',
  'card_statement',
  'category',
  'movement',
]

const UNDO = new Error('undo')

/** Applies the migration as the runner does, in one transaction, then undoes it once `check` has read the result. */
async function migrated(check: (tx: Transaction) => Promise<void>, script = SCRIPT): Promise<void> {
  await inTransaction(async (tx) => {
    await tx.unsafe(script).simple()
    await check(tx)
    throw UNDO
  }).catch((error) => {
    if (error !== UNDO) throw error
  })
}

/** The migration with `fault` slipped in after the entries are written and before they are compared. */
function withFault(fault: string): string {
  const parts = SCRIPT.split('-- Reconciliation.')
  assert.equal(parts.length, 2, 'the mark the faults are slipped before is gone from the migration')
  return parts.join(`${fault};\n-- Reconciliation.`)
}

async function connectTo(url: string): Promise<void> {
  await closeDb()
  process.env.DATABASE_URL = url
}

before(async () => {
  await db().unsafe(`drop database if exists "${ownName}"`)
  await db().unsafe(`create database "${ownName}"`)
  // Truncating auth_user names every table it empties.
  await db().unsafe(`alter database "${ownName}" set client_min_messages = warning`)
  await connectTo(ownUrl)
  for (const extension of ['vector', 'pg_trgm', 'unaccent'])
    await db().unsafe(`create extension ${extension}`)
  const earlier = readdirSync(folder).filter((file) => file.endsWith('.sql') && file < MIGRATION)
  for (const file of earlier.sort()) await db().unsafe(read(file)).simple()
})

beforeEach(async () => {
  await db()`truncate auth_user, instrument cascade`
})

after(async () => {
  await connectTo(packageUrl)
  await db().unsafe(`drop database if exists "${ownName}"`)
  await closeDb()
})

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const BROKER = id(2)
const NEIGHBOUR_BROKER = id(3)
const PURCHASE = id(11)
const SALE = id(12)
const DIVIDEND = id(13)
const FEE = id(14)
const NEIGHBOUR_PURCHASE = id(15)

/** A little of everything the ledger holds, and one operation of each type. */
async function seed(): Promise<void> {
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('holder', 'holder', 'holder@test.local', true), ('neighbour', 'neighbour', 'neighbour@test.local', true);

      insert into account (id, user_id, name, behavior, opening_balance, opened_on) values
        ('${CHECKING}', 'holder', 'Everyday', 'payment', 1000.10, '2026-01-01'),
        ('${BROKER}', 'holder', 'Brokerage', 'investment', 0, null),
        ('${NEIGHBOUR_BROKER}', 'neighbour', 'Brokerage', 'investment', 5000, '2026-01-01');
      insert into category (id, user_id, name) values ('${id(21)}', 'holder', 'Groceries');
      insert into actor (id, user_id, name) values ('${id(22)}', 'holder', 'Corner shop');
      insert into actor_alias (actor_id, user_id, alias) values ('${id(22)}', 'holder', 'CB CORNER');
      insert into card (id, user_id, name, account_id, expiry_month, debit_mode,
                        statement_day, statement_shift, debit_day, debit_shift)
      values ('${id(23)}', 'holder', 'Blue card', '${CHECKING}', '2028-01-01', 'deferred', 25, 'none', 5, 'none');
      insert into card_statement (id, card_id, cut_off_on, due_on, debited_on) values
        ('${id(24)}', '${id(23)}', '2026-02-25', '2026-03-05', '2026-03-05'),
        ('${id(25)}', '${id(23)}', '2026-03-25', '2026-04-05', null);
      insert into balance_check (user_id, account_id, checked_on, computed_balance, declared_balance)
      values ('holder', '${CHECKING}', '2026-01-31', 1000.10, 1000.10);

      insert into movement (user_id, happened_on, amount, source_account_id, target_account_id) values
        ('holder', '2026-02-01', 800, '${CHECKING}', '${BROKER}');
      insert into movement (user_id, happened_on, amount, source_account_id, target_actor_id, category_id,
                            card_id, card_statement_id, purchased_on) values
        ('holder', '2026-03-05', 42.42, '${CHECKING}', '${id(22)}', '${id(21)}', '${id(23)}', '${id(24)}', '2026-02-10'),
        ('holder', '2026-04-05', 13.37, '${CHECKING}', '${id(22)}', '${id(21)}', '${id(23)}', '${id(25)}', '2026-03-10');

      insert into instrument (id, kind, price_source, price_source_ref, name, symbol, isin, currency)
      values ('${id(31)}', 'equity', 'yahoo', 'ACME', 'Acme Corporation', 'ACME', 'US0000000001', 'USD');
      insert into asset (id, user_id, name, instrument_id) values
        ('${id(32)}', 'holder', 'Acme', '${id(31)}'), ('${id(33)}', 'neighbour', 'Acme', '${id(31)}');
      insert into investment_operation (id, user_id, account_id, asset_id, type, quantity, amount, operated_on) values
        ('${PURCHASE}', 'holder', '${BROKER}', '${id(32)}', 'buy', 3, 654.32, '2026-02-02'),
        ('${SALE}', 'holder', '${BROKER}', '${id(32)}', 'sell', 1, 234.56, '2026-02-03'),
        ('${DIVIDEND}', 'holder', '${BROKER}', '${id(32)}', 'dividend', null, 7.89, '2026-02-04'),
        ('${FEE}', 'holder', '${BROKER}', null, 'fee', null, 0.99, '2026-02-05'),
        ('${NEIGHBOUR_PURCHASE}', 'neighbour', '${NEIGHBOUR_BROKER}', '${id(33)}', 'buy', 2, 654.32, '2026-02-02');
    `)
    .simple()
}

/** Every row of the tables that move and of the operations, no schema named, as packages/core reads them. */
async function stored(sql: Executor): Promise<Record<string, string[]>> {
  const rows: Record<string, string[]> = {}
  for (const table of TABLES)
    rows[table] = (await sql`select t::text as row from ${sql(table)} t order by 1`).map(({ row }) => row)
  rows.operation = (
    await sql`select (to_jsonb(o) - 'cash_entry_id')::text as row from investment_operation o order by 1`
  ).map(({ row }) => row)
  return rows
}

const entriesOf = async (sql: Executor) => [
  ...(await sql`
    select o.id as operation, e.user_id, e.account_id, e.happened_on, e.amount
    from ledger.cash_entry e left join investment_operation o on o.cash_entry_id = e.id
    order by o.id
  `),
]

test('an empty database gains the tables of the ledger, and public loses them', async () => {
  await migrated(async (tx) => {
    assert.deepEqual(
      [
        ...(await tx`
          select schemaname || '.' || tablename as name from pg_tables
          where schemaname = 'ledger' or tablename = any(${TABLES}) order by 1
        `),
      ].map(({ name }) => name),
      [...TABLES, 'cash_entry'].sort().map((table) => `ledger.${table}`),
    )
    assert.deepEqual(await entriesOf(tx), [])
  })
})

test('every row is kept, and is still found by a query that names no schema', async () => {
  await seed()
  const before = await stored(db())
  assert.deepEqual(
    Object.values(before).map((rows) => rows.length),
    [3, 1, 1, 1, 1, 2, 1, 3, 5],
  )
  await migrated(async (tx) => assert.deepEqual(await stored(tx), before))
})

test('each operation gets the entry of the cash it moved, and an account without one gets none', async () => {
  await seed()
  await migrated(async (tx) => {
    const ofHolder = { userId: 'holder', accountId: BROKER }
    assert.deepEqual(await entriesOf(tx), [
      { operation: PURCHASE, ...ofHolder, happenedOn: '2026-02-02', amount: '-654.32' },
      { operation: SALE, ...ofHolder, happenedOn: '2026-02-03', amount: '234.56' },
      { operation: DIVIDEND, ...ofHolder, happenedOn: '2026-02-04', amount: '7.89' },
      { operation: FEE, ...ofHolder, happenedOn: '2026-02-05', amount: '-0.99' },
      {
        operation: NEIGHBOUR_PURCHASE,
        userId: 'neighbour',
        accountId: NEIGHBOUR_BROKER,
        happenedOn: '2026-02-02',
        amount: '-654.32',
      },
    ])
  })
})

const ENTRY_OF_PURCHASE = `(select cash_entry_id from investment_operation where id = '${PURCHASE}')`
const DIFFERS = `user holder: operation ${PURCHASE} and its cash entry differ`

for (const { fault, script, gap } of [
  {
    fault: 'an operation left without its entry',
    script: `update investment_operation set cash_entry_id = null where id = '${PURCHASE}'`,
    gap: DIFFERS,
  },
  {
    fault: 'an entry no operation asked for',
    script: `insert into ledger.cash_entry (id, user_id, account_id, happened_on, amount)
             values ('${id(41)}', 'holder', '${CHECKING}', '2026-02-02', 77.77)`,
    gap: `user holder: cash entry ${id(41)} comes from no operation`,
  },
  {
    fault: 'an entry one cent off',
    script: `update ledger.cash_entry set amount = amount + 0.01 where id = ${ENTRY_OF_PURCHASE}`,
    gap: DIFFERS,
  },
  {
    fault: 'an entry on another day',
    script: `update ledger.cash_entry set happened_on = happened_on + 1 where id = ${ENTRY_OF_PURCHASE}`,
    gap: DIFFERS,
  },
  {
    fault: 'an entry on another account',
    script: `update ledger.cash_entry set account_id = '${CHECKING}' where id = ${ENTRY_OF_PURCHASE}`,
    gap: DIFFERS,
  },
  {
    fault: 'an entry handed to someone else',
    script: `update ledger.cash_entry set user_id = 'neighbour' where id = ${ENTRY_OF_PURCHASE}`,
    gap: DIFFERS,
  },
  {
    fault: 'a movement altered on the way',
    script: `update ledger.movement set amount = amount + 0.01 where target_account_id = '${BROKER}'`,
    gap: `user holder: the balance of account ${BROKER} changed`,
  },
]) {
  test(`${fault} undoes the whole migration, and the error says which row without saying what it holds`, async () => {
    await seed()
    const before = await stored(db())

    await assert.rejects(
      migrated(async () => {}, withFault(script)),
      (error: Error & { detail?: string }) => {
        const said = `${error.message} ${error.detail ?? ''}`
        assert.match(said, /^reconciliation_gap: /)
        assert.ok(said.includes(gap), said)
        assert.doesNotMatch(said, /654|77[.,]77|Brokerage|Everyday|Acme|test\.local/)
        return true
      },
    )

    assert.deepEqual(await stored(db()), before)
    assert.deepEqual([...(await db()`select to_regnamespace('ledger') as schema`)], [{ schema: null }])
  })
}

test('an account opened in the future is no gap', async () => {
  await seed()
  await db()`update account set opened_on = current_date + 30 where id in (${CHECKING}, ${NEIGHBOUR_BROKER})`
  await migrated(async (tx) => assert.equal((await entriesOf(tx)).length, 5))
})

test('a person who has operations cannot be deleted, and nothing of theirs is lost', async () => {
  await seed()
  await migrated(async (tx) => {
    const before = [await stored(tx), await entriesOf(tx)]
    await assert.rejects(
      tx.savepoint((attempt) => attempt`delete from auth_user where id = 'holder'`),
      { code: '23503' },
    )
    assert.deepEqual([await stored(tx), await entriesOf(tx)], before)
  })
})

test('a page that holds one table and asks for another goes through, and so does the migration', {
  timeout: 30_000,
}, async () => {
  await seed()
  const holds = Promise.withResolvers<void>()

  const page = inTransaction(async (tx) => {
    await tx`select id from card`
    holds.resolve()
    // The migration has locked movement and now waits for card, which this page holds.
    for (let waits = false; !waits; )
      [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (
          select from pg_locks where relation = 'card'::regclass and mode = 'AccessExclusiveLock' and not granted
        ) as waits
      `
    return (await tx`select id from movement`).length
  })
  await holds.promise
  const migration = migrated(async (tx) => assert.equal((await entriesOf(tx)).length, 5))

  assert.deepEqual(await Promise.all([page, migration]), [3, undefined])
})
