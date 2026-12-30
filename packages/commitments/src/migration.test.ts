import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { after, before, beforeEach, test } from 'node:test'
import { closeDb, db, type Executor, inTransaction, type Transaction } from '@abacus/platform'
import { packageDatabaseUrl } from '@abacus/test-harness/database'

// A database of its own, stopped where 0039 finds it: the package's is already past it.
const packageUrl = process.env.DATABASE_URL ?? ''
const ownUrl = packageDatabaseUrl(process.env.TEST_DATABASE_URL ?? '', 'commitments_migration')
const ownName = new URL(ownUrl).pathname.slice(1)

const MIGRATION = '0039_commitments.sql'
const folder = new URL('../../../migrations/', import.meta.url)
const read = (file: string) => readFileSync(new URL(file, folder), 'utf8')
const SCRIPT = read(MIGRATION)
const TABLES = ['commitment', 'commitment_event', 'financing_installment']
const VIEWS = [
  'commitment_reserve',
  'expense_refund',
  'financing_coverage',
  'reserve_draw',
  'reserve_release',
  'share_refund',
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

/** The migration with `fault` slipped in after the links are copied and before they are compared. */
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
const JOINT = id(2)
const BROKER = id(3)
const NEIGHBOUR_CHECKING = id(4)
const SHOP = id(5)
const FRIEND = id(6)
const NEIGHBOUR_SHOP = id(7)
const SUBSCRIPTION = id(11)
const FINANCING = id(12)
const PLAN = id(13)
const NEIGHBOUR_SUBSCRIPTION = id(14)
const FIRST_LINE = id(21)
const SECOND_LINE = id(22)
const SUBSCRIPTION_PAID = id(31)
const LINE_PAID = id(32)
const PLAN_PAID = id(33)
const GROCERIES = id(34)
const NEIGHBOUR_PAID = id(35)

/**
 * One commitment of each kind with an occurrence paid, and one of a neighbour. The
 * subscription is cancelled with money left in its reserve, and a friend owes a
 * share of the financing: every view of the refunds and reserves has a row.
 */
async function seed(): Promise<void> {
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('holder', 'holder', 'holder@test.local', true), ('neighbour', 'neighbour', 'neighbour@test.local', true);

      insert into account (id, user_id, name, behavior) values
        ('${CHECKING}', 'holder', 'Everyday', 'payment'),
        ('${JOINT}', 'holder', 'Joint', 'payment'),
        ('${BROKER}', 'holder', 'Brokerage', 'investment'),
        ('${NEIGHBOUR_CHECKING}', 'neighbour', 'Everyday', 'payment');
      insert into actor (id, user_id, name) values
        ('${SHOP}', 'holder', 'Corner shop'), ('${FRIEND}', 'holder', 'Friend'),
        ('${NEIGHBOUR_SHOP}', 'neighbour', 'Corner shop');
      insert into instrument (id, kind, price_source, price_source_ref, name, symbol, isin, currency)
      values ('${id(41)}', 'equity', 'yahoo', 'ACME', 'Acme Corporation', 'ACME', 'US0000000001', 'USD');
      insert into asset (id, user_id, name, instrument_id) values ('${id(42)}', 'holder', 'Acme', '${id(41)}');

      insert into commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on, cancelled_on)
      values ('${SUBSCRIPTION}', 'holder', 'subscription', 'Streaming', '${SHOP}', '${CHECKING}', 654.32, 'month', '2026-03-01', '2026-02-15'),
             ('${NEIGHBOUR_SUBSCRIPTION}', 'neighbour', 'subscription', 'Streaming', '${NEIGHBOUR_SHOP}', '${NEIGHBOUR_CHECKING}', 654.32, 'month', '2026-03-01', null);
      insert into commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on, installments_total, total_amount)
      values ('${FINANCING}', 'holder', 'financing', 'Sofa', '${SHOP}', '${CHECKING}', 100, 'month', '2026-03-10', 2, 200);
      insert into commitment (id, user_id, kind, label, account_id, amount, period_unit, next_due_on, target_account_id, target_account_behavior, asset_id)
      values ('${PLAN}', 'holder', 'investment_plan', 'Savings plan', '${CHECKING}', 50, 'month', '2026-03-05', '${BROKER}', 'investment', '${id(42)}');
      insert into commitment_event (commitment_id, occurred_on, type, amount, currency)
      values ('${SUBSCRIPTION}', '2026-01-01', 'created', 654.32, 'EUR');
      insert into commitment_event (commitment_id, occurred_on, type, account_id)
      values ('${SUBSCRIPTION}', '2026-02-01', 'account_changed', '${JOINT}');

      insert into movement (id, user_id, happened_on, amount, source_account_id, target_actor_id, commitment_id) values
        ('${SUBSCRIPTION_PAID}', 'holder', '2026-02-01', 654.32, '${JOINT}', '${SHOP}', '${SUBSCRIPTION}'),
        ('${LINE_PAID}', 'holder', '2026-02-10', 100, '${CHECKING}', '${SHOP}', '${FINANCING}'),
        ('${GROCERIES}', 'holder', '2026-02-11', 77.77, '${CHECKING}', '${SHOP}', null),
        ('${NEIGHBOUR_PAID}', 'neighbour', '2026-02-01', 654.32, '${NEIGHBOUR_CHECKING}', '${NEIGHBOUR_SHOP}', '${NEIGHBOUR_SUBSCRIPTION}');
      insert into movement (id, user_id, happened_on, amount, source_account_id, target_account_id, commitment_id)
      values ('${PLAN_PAID}', 'holder', '2026-02-05', 50, '${CHECKING}', '${BROKER}', '${PLAN}');
      insert into financing_installment (id, commitment_id, position, due_on, amount, movement_id) values
        ('${FIRST_LINE}', '${FINANCING}', 1, '2026-02-10', 100, '${LINE_PAID}'),
        ('${SECOND_LINE}', '${FINANCING}', 2, '2026-03-10', 100, null);

      insert into advance_share (id, user_id, commitment_id, debtor_actor_id, amount)
      values ('${id(51)}', 'holder', '${FINANCING}', '${FRIEND}', 80);
      insert into movement (user_id, happened_on, amount, source_actor_id, target_account_id, refunds_share_id)
      values ('holder', '2026-02-12', 60, '${FRIEND}', '${CHECKING}', '${id(51)}');
      insert into movement (user_id, happened_on, amount, source_actor_id, target_account_id, reserves_commitment_id)
      values ('holder', '2026-01-20', 1000, '${FRIEND}', '${JOINT}', '${SUBSCRIPTION}');
    `)
    .simple()
}

/** Every row of `names`, no schema named, as packages/core reads them. */
async function stored(sql: Executor, names: readonly string[]): Promise<Record<string, string[]>> {
  const rows: Record<string, string[]> = {}
  for (const name of names)
    rows[name] = (await sql`select t::text as row from ${sql(name)} t order by 1`).map(({ row }) => row)
  return rows
}

const linksIn = async (sql: Executor) => [
  ...(await sql`select movement_id, commitment_id from commitments.payment order by movement_id`),
]

test('an empty database gains the tables of the commitments, and public loses them', async () => {
  await migrated(async (tx) => {
    assert.deepEqual(
      [
        ...(await tx`
          select schemaname || '.' || tablename as name from pg_tables
          where schemaname = 'commitments' or tablename = any(${TABLES}) order by 1
        `),
      ].map(({ name }) => name),
      [...TABLES, 'payment'].sort().map((table) => `commitments.${table}`),
    )
    assert.deepEqual(await linksIn(tx), [])
  })
})

test('every row is kept, and is still found by a query that names no schema', async () => {
  await seed()
  const before = await stored(db(), [...TABLES, 'movement'])
  assert.deepEqual(
    Object.values(before).map((rows) => rows.length),
    [4, 2, 2, 7],
  )
  await migrated(async (tx) => assert.deepEqual(await stored(tx, [...TABLES, 'movement']), before))
})

test('each movement that paid an occurrence is linked to its commitment, and no other movement is', async () => {
  await seed()
  await migrated(async (tx) =>
    assert.deepEqual(await linksIn(tx), [
      { movementId: SUBSCRIPTION_PAID, commitmentId: SUBSCRIPTION },
      { movementId: LINE_PAID, commitmentId: FINANCING },
      { movementId: PLAN_PAID, commitmentId: PLAN },
      { movementId: NEIGHBOUR_PAID, commitmentId: NEIGHBOUR_SUBSCRIPTION },
    ]),
  )
})

test('the refunds and the reserves say the same before and after', async () => {
  await seed()
  const before = await stored(db(), VIEWS)
  for (const [view, rows] of Object.entries(before)) assert.notEqual(rows.length, 0, `${view} has no row`)
  await migrated(async (tx) => assert.deepEqual(await stored(tx, VIEWS), before))
})

const differs = (movement: string, user = 'holder') =>
  `user ${user}: movement ${movement} and its payment differ`

for (const { fault, script, gap } of [
  {
    fault: 'a link lost on the way',
    script: `delete from commitments.payment where movement_id = '${SUBSCRIPTION_PAID}'`,
    gap: differs(SUBSCRIPTION_PAID),
  },
  {
    fault: 'a link nobody declared',
    script: `insert into commitments.payment (movement_id, commitment_id) values ('${GROCERIES}', '${SUBSCRIPTION}')`,
    gap: differs(GROCERIES),
  },
  {
    fault: 'a link passed to another commitment',
    script: `update commitments.payment set commitment_id = '${PLAN}' where movement_id = '${SUBSCRIPTION_PAID}'`,
    gap: differs(SUBSCRIPTION_PAID),
  },
  {
    fault: 'a movement that pays the commitment of someone else',
    script: `
      update ledger.movement set commitment_id = '${SUBSCRIPTION}' where id = '${NEIGHBOUR_PAID}';
      update commitments.payment set commitment_id = '${SUBSCRIPTION}' where movement_id = '${NEIGHBOUR_PAID}'`,
    gap: `user neighbour: movement ${NEIGHBOUR_PAID} pays commitment ${SUBSCRIPTION} of someone else`,
  },
  {
    fault: 'an installment settled by a movement of another commitment',
    script: `update commitments.financing_installment set movement_id = '${SUBSCRIPTION_PAID}' where id = '${SECOND_LINE}'`,
    gap: `user holder: installment ${SECOND_LINE} is settled by movement ${SUBSCRIPTION_PAID}, which does not pay its commitment`,
  },
  {
    fault: 'an installment settled by a movement that pays nothing',
    script: `update commitments.financing_installment set movement_id = '${GROCERIES}' where id = '${SECOND_LINE}'`,
    gap: `user holder: installment ${SECOND_LINE} is settled by movement ${GROCERIES}, which does not pay its commitment`,
  },
]) {
  test(`${fault} undoes the whole migration, and the error says which row without saying what it holds`, async () => {
    await seed()
    const before = await stored(db(), [...TABLES, 'movement'])

    await assert.rejects(
      migrated(async () => {}, withFault(script)),
      (error: Error & { detail?: string }) => {
        const said = `${error.message} ${error.detail ?? ''}`
        assert.match(said, /^reconciliation_gap: /)
        assert.ok(said.includes(gap), said)
        assert.doesNotMatch(said, /654|77[.,]77|Streaming|Sofa|Everyday|Corner|test\.local/)
        return true
      },
    )

    assert.deepEqual(await stored(db(), [...TABLES, 'movement']), before)
    assert.deepEqual([...(await db()`select to_regnamespace('commitments') as schema`)], [{ schema: null }])
  })
}

test('a payment deleted by the image in service is owed again, and leaves no link behind', async () => {
  await seed()
  await migrated(async (tx) => {
    // What packages/core runs before 0039: neither statement knows the table of the links.
    await tx`update financing_installment set movement_id = null, updated_at = now() where movement_id = ${LINE_PAID}`
    await tx`delete from movement where user_id = 'holder' and id = ${LINE_PAID}`

    assert.deepEqual(
      [...(await tx`select id, movement_id from financing_installment order by position`)],
      [
        { id: FIRST_LINE, movementId: null },
        { id: SECOND_LINE, movementId: null },
      ],
    )
    assert.deepEqual(
      (await linksIn(tx)).map(({ movementId }) => movementId),
      [SUBSCRIPTION_PAID, PLAN_PAID, NEIGHBOUR_PAID],
    )
  })
})

test('an account fed by a plan is still an investment account, whoever asks to change it', async () => {
  await seed()
  await migrated(async (tx) => {
    await assert.rejects(
      tx.savepoint((attempt) => attempt`update account set behavior = 'savings' where id = ${BROKER}`),
      { code: '23503' },
    )
  })
})

test('a page that holds one table and asks for another goes through, and so does the migration', {
  timeout: 30_000,
}, async () => {
  await seed()
  const holds = Promise.withResolvers<void>()

  const page = inTransaction(async (tx) => {
    await tx`select id from financing_installment`
    holds.resolve()
    // The migration has locked commitment and now waits for the installments, which this page holds.
    for (let waits = false; !waits; )
      [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (
          select from pg_locks
          where relation = 'financing_installment'::regclass and mode = 'AccessExclusiveLock' and not granted
        ) as waits
      `
    return (await tx`select id from commitment`).length
  })
  await holds.promise
  const migration = migrated(async (tx) => assert.equal((await linksIn(tx)).length, 4))

  assert.deepEqual(await Promise.all([page, migration]), [4, undefined])
})
