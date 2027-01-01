import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { after, before, beforeEach, test } from 'node:test'
import { closeDb, db, type Executor, inTransaction, type Transaction } from '@abacus/platform'
import { packageDatabaseUrl } from '@abacus/test-harness/database'

// A database of its own, stopped where 0040 finds it: the package's is already past it.
const packageUrl = process.env.DATABASE_URL ?? ''
const ownUrl = packageDatabaseUrl(process.env.TEST_DATABASE_URL ?? '', 'recoveries_migration')
const ownName = new URL(ownUrl).pathname.slice(1)

const MIGRATION = '0040_recoveries.sql'
const folder = new URL('../../../migrations/', import.meta.url)
const read = (file: string) => readFileSync(new URL(file, folder), 'utf8')
const SCRIPT = read(MIGRATION)
const TABLES = ['advance_share', 'advance_share_installment']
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
const NEIGHBOUR_CHECKING = id(2)
const SHOP = id(3)
const FRIEND = id(4)
const EMPLOYER = id(5)
const NEIGHBOUR_FRIEND = id(6)
const SUBSCRIPTION = id(11)
const FINANCING = id(12)
const NEIGHBOUR_SUBSCRIPTION = id(13)
const DINNER = id(21)
const GROCERIES = id(22)
const SUBSCRIPTION_PAID = id(23)
const LINE_PAID = id(24)
const NEIGHBOUR_DINNER = id(25)
const DINNER_SHARE = id(31)
const EMPLOYER_SHARE = id(32)
const SOFA_SHARE = id(33)
const RULE = id(34)
const NEIGHBOUR_SHARE = id(35)
const DINNER_BACK = id(41)
const SOFA_BACK = id(42)
const COVERED = id(43)
const SALARY = id(44)
const NEIGHBOUR_BACK = id(45)
const NEIGHBOUR_COVERED = id(46)

/**
 * A dinner two people owe a part of, one with a plan and a refund; a financing
 * a friend owes a share of the total of; a cancelled subscription, shared at
 * each occurrence, with money left in its reserve. A neighbour has a refund and a
 * reserve too. Every view of the refunds and the reserves has a row.
 */
async function seed(): Promise<void> {
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('holder', 'holder', 'holder@test.local', true), ('neighbour', 'neighbour', 'neighbour@test.local', true);
      insert into account (id, user_id, name, behavior) values
        ('${CHECKING}', 'holder', 'Everyday', 'payment'), ('${NEIGHBOUR_CHECKING}', 'neighbour', 'Everyday', 'payment');
      insert into actor (id, user_id, name) values
        ('${SHOP}', 'holder', 'Corner shop'), ('${FRIEND}', 'holder', 'Friend'), ('${EMPLOYER}', 'holder', 'Employer'),
        ('${NEIGHBOUR_FRIEND}', 'neighbour', 'Friend');

      insert into commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on, cancelled_on)
      values ('${SUBSCRIPTION}', 'holder', 'subscription', 'Streaming', '${SHOP}', '${CHECKING}', 20, 'month', '2026-03-01', '2026-02-15'),
             ('${NEIGHBOUR_SUBSCRIPTION}', 'neighbour', 'subscription', 'Streaming', '${NEIGHBOUR_FRIEND}', '${NEIGHBOUR_CHECKING}', 20, 'month', '2026-03-01', null);
      insert into commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on, installments_total, total_amount)
      values ('${FINANCING}', 'holder', 'financing', 'Sofa', '${SHOP}', '${CHECKING}', 100, 'month', '2026-03-10', 2, 200);

      insert into movement (id, user_id, happened_on, amount, source_account_id, target_actor_id, commitment_id) values
        ('${DINNER}', 'holder', '2026-02-01', 654.32, '${CHECKING}', '${SHOP}', null),
        ('${GROCERIES}', 'holder', '2026-02-02', 77.77, '${CHECKING}', '${SHOP}', null),
        ('${SUBSCRIPTION_PAID}', 'holder', '2026-02-01', 20, '${CHECKING}', '${SHOP}', '${SUBSCRIPTION}'),
        ('${LINE_PAID}', 'holder', '2026-02-10', 100, '${CHECKING}', '${SHOP}', '${FINANCING}'),
        ('${NEIGHBOUR_DINNER}', 'neighbour', '2026-02-01', 30, '${NEIGHBOUR_CHECKING}', '${NEIGHBOUR_FRIEND}', null);
      insert into commitments.payment (movement_id, commitment_id) values
        ('${SUBSCRIPTION_PAID}', '${SUBSCRIPTION}'), ('${LINE_PAID}', '${FINANCING}');
      insert into financing_installment (commitment_id, position, due_on, amount, movement_id) values
        ('${FINANCING}', 1, '2026-02-10', 100, '${LINE_PAID}'), ('${FINANCING}', 2, '2026-03-10', 100, null);

      insert into advance_share (id, user_id, movement_id, debtor_actor_id, amount) values
        ('${DINNER_SHARE}', 'holder', '${DINNER}', '${FRIEND}', 300),
        ('${EMPLOYER_SHARE}', 'holder', '${DINNER}', '${EMPLOYER}', 50),
        ('${NEIGHBOUR_SHARE}', 'neighbour', '${NEIGHBOUR_DINNER}', '${NEIGHBOUR_FRIEND}', 30);
      insert into advance_share (id, user_id, commitment_id, per_occurrence, debtor_actor_id, amount) values
        ('${SOFA_SHARE}', 'holder', '${FINANCING}', false, '${FRIEND}', 80),
        ('${RULE}', 'holder', '${SUBSCRIPTION}', true, '${EMPLOYER}', 10);
      insert into advance_share_installment (share_id, position, due_on, amount) values
        ('${DINNER_SHARE}', 1, '2026-03-01', 100), ('${DINNER_SHARE}', 2, '2026-04-01', 200);

      insert into movement (id, user_id, happened_on, amount, source_actor_id, target_account_id,
                            refunds_share_id, reserves_commitment_id) values
        ('${DINNER_BACK}', 'holder', '2026-02-11', 120, '${FRIEND}', '${CHECKING}', '${DINNER_SHARE}', null),
        ('${SOFA_BACK}', 'holder', '2026-02-12', 60, '${FRIEND}', '${CHECKING}', '${SOFA_SHARE}', null),
        ('${COVERED}', 'holder', '2026-01-20', 1000, '${FRIEND}', '${CHECKING}', null, '${SUBSCRIPTION}'),
        ('${SALARY}', 'holder', '2026-01-31', 2000, '${EMPLOYER}', '${CHECKING}', null, null),
        ('${NEIGHBOUR_BACK}', 'neighbour', '2026-02-03', 30, '${NEIGHBOUR_FRIEND}', '${NEIGHBOUR_CHECKING}', '${NEIGHBOUR_SHARE}', null),
        ('${NEIGHBOUR_COVERED}', 'neighbour', '2026-02-04', 40, '${NEIGHBOUR_FRIEND}', '${NEIGHBOUR_CHECKING}', null, '${NEIGHBOUR_SUBSCRIPTION}');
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

const refundsIn = async (sql: Executor) => [
  ...(await sql`select movement_id, share_id from recoveries.refund order by movement_id`),
]
const fundingsIn = async (sql: Executor) => [
  ...(await sql`select movement_id, commitment_id from recoveries.reserve_funding order by movement_id`),
]

test('an empty database gains the tables of the recoveries, and public loses them', async () => {
  await migrated(async (tx) => {
    assert.deepEqual(
      [
        ...(await tx`
          select schemaname || '.' || tablename as name from pg_tables
          where schemaname = 'recoveries' or tablename = any(${TABLES}) order by 1
        `),
      ].map(({ name }) => name),
      [...TABLES, 'refund', 'reserve_funding'].map((table) => `recoveries.${table}`),
    )
    assert.deepEqual([await refundsIn(tx), await fundingsIn(tx)], [[], []])
  })
})

test('every row is kept, and is still found by a query that names no schema', async () => {
  await seed()
  const kept = [...TABLES, 'movement', 'commitment']
  const before = await stored(db(), kept)
  assert.deepEqual(
    Object.values(before).map((rows) => rows.length),
    [5, 2, 11, 3],
  )
  await migrated(async (tx) => assert.deepEqual(await stored(tx, kept), before))
})

test('each income is linked to the share it pays back or to the commitment it was received for, and no other is', async () => {
  await seed()
  await migrated(async (tx) => {
    assert.deepEqual(await refundsIn(tx), [
      { movementId: DINNER_BACK, shareId: DINNER_SHARE },
      { movementId: SOFA_BACK, shareId: SOFA_SHARE },
      { movementId: NEIGHBOUR_BACK, shareId: NEIGHBOUR_SHARE },
    ])
    assert.deepEqual(await fundingsIn(tx), [
      { movementId: COVERED, commitmentId: SUBSCRIPTION },
      { movementId: NEIGHBOUR_COVERED, commitmentId: NEIGHBOUR_SUBSCRIPTION },
    ])
  })
})

test('the refunds and the reserves say the same before and after', async () => {
  await seed()
  const before = await stored(db(), VIEWS)
  for (const [view, rows] of Object.entries(before)) assert.notEqual(rows.length, 0, `${view} has no row`)
  await migrated(async (tx) => assert.deepEqual(await stored(tx, VIEWS), before))
})

test('what is already over a rule goes through: more back than owed, more owed than spent, a plan that is not its share', async () => {
  await seed()
  await db().unsafe(`
    update movement set amount = 900 where id = '${DINNER_BACK}';
    update advance_share set amount = 700 where id = '${EMPLOYER_SHARE}';
    update advance_share_installment set amount = 1 where share_id = '${DINNER_SHARE}';
  `)
  await migrated(async (tx) => assert.equal((await refundsIn(tx)).length, 3))
})

const differs = (what: 'refund' | 'reserve funding', movement: string) =>
  `user holder: movement ${movement} and its ${what} differ`

for (const { fault, script, gap } of [
  {
    fault: 'a refund lost on the way',
    script: `delete from recoveries.refund where movement_id = '${DINNER_BACK}'`,
    gap: differs('refund', DINNER_BACK),
  },
  {
    fault: 'a refund nobody declared',
    script: `insert into recoveries.refund (movement_id, share_id) values ('${SALARY}', '${EMPLOYER_SHARE}')`,
    gap: differs('refund', SALARY),
  },
  {
    fault: 'a refund passed to another share',
    script: `update recoveries.refund set share_id = '${EMPLOYER_SHARE}' where movement_id = '${DINNER_BACK}'`,
    gap: differs('refund', DINNER_BACK),
  },
  {
    fault: 'money received for a commitment lost on the way',
    script: `delete from recoveries.reserve_funding where movement_id = '${COVERED}'`,
    gap: differs('reserve funding', COVERED),
  },
  {
    fault: 'money received for a commitment nobody declared',
    script: `insert into recoveries.reserve_funding (movement_id, commitment_id) values ('${SALARY}', '${FINANCING}')`,
    gap: differs('reserve funding', SALARY),
  },
  {
    fault: 'money received for a commitment passed to another one',
    script: `update recoveries.reserve_funding set commitment_id = '${FINANCING}' where movement_id = '${COVERED}'`,
    gap: differs('reserve funding', COVERED),
  },
  {
    fault: 'an income that pays back what is owed to someone else',
    script: `
      update ledger.movement set refunds_share_id = '${DINNER_SHARE}' where id = '${NEIGHBOUR_BACK}';
      update recoveries.refund set share_id = '${DINNER_SHARE}' where movement_id = '${NEIGHBOUR_BACK}'`,
    gap: `user neighbour: movement ${NEIGHBOUR_BACK} pays back share ${DINNER_SHARE} of someone else`,
  },
  {
    fault: 'an income received for the commitment of someone else',
    script: `
      update ledger.movement set reserves_commitment_id = '${SUBSCRIPTION}' where id = '${NEIGHBOUR_COVERED}';
      update recoveries.reserve_funding set commitment_id = '${SUBSCRIPTION}' where movement_id = '${NEIGHBOUR_COVERED}'`,
    gap: `user neighbour: movement ${NEIGHBOUR_COVERED} was received for commitment ${SUBSCRIPTION} of someone else`,
  },
  {
    fault: 'an income that pays back a share and feeds a reserve at once',
    script: `
      update ledger.movement set reserves_commitment_id = '${FINANCING}' where id = '${SOFA_BACK}';
      insert into recoveries.reserve_funding (movement_id, commitment_id) values ('${SOFA_BACK}', '${FINANCING}')`,
    gap: `user holder: movement ${SOFA_BACK} pays back share ${SOFA_SHARE} and was received for commitment ${FINANCING}`,
  },
]) {
  test(`${fault} undoes the whole migration, and the error says which row without saying what it holds`, async () => {
    await seed()
    const kept = [...TABLES, 'movement']
    const before = await stored(db(), kept)

    await assert.rejects(
      migrated(async () => {}, withFault(script)),
      (error: Error & { detail?: string }) => {
        const said = `${error.message} ${error.detail ?? ''}`
        assert.match(said, /^reconciliation_gap: /)
        assert.ok(said.includes(gap), said)
        assert.doesNotMatch(said, /654|77[.,]77|Streaming|Sofa|Everyday|Friend|Corner|test\.local/)
        return true
      },
    )

    assert.deepEqual(await stored(db(), kept), before)
    assert.deepEqual([...(await db()`select to_regnamespace('recoveries') as schema`)], [{ schema: null }])
  })
}

test('twenty gaps at most are named, however many there are', async () => {
  await seed()
  await db()`
    insert into movement (user_id, happened_on, amount, source_actor_id, target_account_id, refunds_share_id)
    select 'holder', '2026-02-20', 1, ${FRIEND}, ${CHECKING}, ${DINNER_SHARE} from generate_series(1, 30)
  `
  await assert.rejects(
    migrated(async () => {}, withFault('delete from recoveries.refund')),
    (error: Error) => error.message.split('; ').length === 20,
  )
})

/*
 * What packages/core runs before 0040, and again after a roll back: none of
 * these statements knows the tables of the links.
 */

test('a share dropped by the image in service takes its plan and its links with it, and leaves plain incomes', async () => {
  await seed()
  await migrated(async (tx) => {
    await tx`
      update movement set refunds_share_id = null, updated_at = now() where refunds_share_id = ${DINNER_SHARE} returning id
    `
    await tx`delete from advance_share where id = ${DINNER_SHARE}`

    assert.deepEqual(
      (await refundsIn(tx)).map(({ movementId }) => movementId),
      [SOFA_BACK, NEIGHBOUR_BACK],
    )
    assert.deepEqual([...(await tx`select id from advance_share_installment`)], [])
    assert.deepEqual(
      [...(await tx`select id, refunds_share_id from movement where id = ${DINNER_BACK}`)],
      [{ id: DINNER_BACK, refundsShareId: null }],
    )
  })
})

test('a refund or an income of a reserve deleted by the image in service leaves no link behind', async () => {
  await seed()
  await migrated(async (tx) => {
    for (const deleted of [DINNER_BACK, COVERED])
      await tx`delete from movement where user_id = 'holder' and id = ${deleted}`

    assert.deepEqual(
      [...(await refundsIn(tx)), ...(await fundingsIn(tx))].map(({ movementId }) => movementId),
      [SOFA_BACK, NEIGHBOUR_BACK, NEIGHBOUR_COVERED],
    )
  })
})

test('a shared expense nothing came back on is still deleted by the image in service, its shares first', async () => {
  await seed()
  await db()`delete from movement where id = ${DINNER_BACK}`
  await migrated(async (tx) => {
    await tx`delete from advance_share where movement_id = ${DINNER}`
    await tx`delete from movement where user_id = 'holder' and id = ${DINNER}`
    assert.deepEqual([...(await tx`select id from movement where id = ${DINNER}`)], [])
  })
})

test('a share is dropped before the income it had is told, as long as both are done together', async () => {
  await seed()
  await migrated(async (tx) => {
    // What a gesture of this version does: the module drops the share, then the column follows.
    await tx.savepoint(async (gesture) => {
      await gesture`delete from recoveries.advance_share where id = ${DINNER_SHARE}`
      await gesture`update ledger.movement set refunds_share_id = null where id = ${DINNER_BACK}`
      await gesture`set constraints all immediate`
    })
    await tx`set constraints all deferred`

    await assert.rejects(
      tx.savepoint(async (gesture) => {
        await gesture`delete from recoveries.advance_share where id = ${SOFA_SHARE}`
        await gesture`set constraints all immediate`
      }),
      { code: '23503', constraint_name: 'movement_refunds_share_id_fkey' },
    )
  })
})

/** What the keys and the constraints that stay refuse, whoever asks. */
for (const { refused, script, code, constraint } of [
  {
    refused: 'an expense deleted under the shares owed on it',
    script: `update movement set refunds_share_id = null; delete from movement where id = '${DINNER}'`,
    code: '23503',
    constraint: 'advance_share_movement_id_fkey',
  },
  {
    refused: 'a commitment deleted under the shares owed on it',
    script: `
      update movement set commitment_id = null, reserves_commitment_id = null;
      delete from commitments.payment; delete from financing_installment; delete from recoveries.reserve_funding;
      delete from commitment where id = '${FINANCING}'`,
    code: '23503',
    constraint: 'advance_share_commitment_id_fkey',
  },
  {
    refused: 'a commitment deleted under the money received for it',
    script: `
      update movement set commitment_id = null, reserves_commitment_id = null;
      delete from commitments.payment; delete from advance_share where id = '${RULE}';
      delete from commitment where id = '${SUBSCRIPTION}'`,
    code: '23503',
    constraint: 'reserve_funding_commitment_id_fkey',
  },
  {
    refused: 'a second share of the same person on the same expense',
    script: `insert into advance_share (user_id, movement_id, debtor_actor_id, amount) values ('holder', '${DINNER}', '${FRIEND}', 1)`,
    code: '23505',
    constraint: 'advance_share_one_per_debtor_on_movement',
  },
  {
    refused: 'a second share of the same person on the same commitment',
    script: `insert into advance_share (user_id, commitment_id, debtor_actor_id, amount) values ('holder', '${FINANCING}', '${FRIEND}', 1)`,
    code: '23505',
    constraint: 'advance_share_one_per_debtor_on_commitment',
  },
  {
    refused: 'a second line at the same place of a plan',
    script: `insert into advance_share_installment (share_id, position, due_on, amount) values ('${DINNER_SHARE}', 1, '2026-05-01', 1)`,
    code: '23505',
    constraint: 'advance_share_installment_position_unique',
  },
  {
    refused: 'a share that rounds to nothing',
    script: `update advance_share set amount = 0.004 where id = '${DINNER_SHARE}'`,
    code: '23514',
    constraint: 'advance_share_amount_check',
  },
  {
    refused: 'a line of a plan that rounds to nothing',
    script: `update advance_share_installment set amount = 0.004`,
    code: '23514',
    constraint: 'advance_share_installment_amount_check',
  },
  {
    refused: 'an income that pays back two shares',
    script: `insert into recoveries.refund (movement_id, share_id) values ('${DINNER_BACK}', '${EMPLOYER_SHARE}')`,
    code: '23505',
    constraint: 'refund_pkey',
  },
  {
    refused: 'an income received for two commitments',
    script: `insert into recoveries.reserve_funding (movement_id, commitment_id) values ('${COVERED}', '${FINANCING}')`,
    code: '23505',
    constraint: 'reserve_funding_pkey',
  },
]) {
  test(`the database still refuses ${refused}`, async () => {
    await seed()
    await migrated(async (tx) => {
      await assert.rejects(
        tx.savepoint(async (attempt) => {
          await attempt.unsafe(script).simple()
          await attempt`set constraints all immediate`
        }),
        { code, constraint_name: constraint },
      )
    })
  })
}

/** The tables a page takes one after the other, as the queries of the image in service do. */
for (const { held, asked } of [
  { held: 'advance_share_installment', asked: 'advance_share' },
  { held: 'advance_share', asked: 'movement' },
  { held: 'movement', asked: 'advance_share' },
  { held: 'commitment', asked: 'advance_share' },
])
  test(`a page that holds ${held} and asks for ${asked} goes through, and so does the migration`, {
    timeout: 30_000,
  }, async () => {
    await seed()
    const holds = Promise.withResolvers<void>()

    const page = inTransaction(async (tx) => {
      const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
      await tx`select id from ${tx(held)}`
      holds.resolve()
      // Asks once the migration waits for this page.
      for (let waits = false; !waits; )
        [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
          select exists (select from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid))) as waits
        `
      return (await tx`select id from ${tx(asked)}`).length > 0
    })
    await holds.promise
    const migration = migrated(async (tx) => assert.equal((await refundsIn(tx)).length, 3))

    assert.deepEqual(await Promise.all([page, migration]), [true, undefined])
  })

test('a gesture that read the movements and then writes one goes through, and so does the migration', {
  timeout: 30_000,
}, async () => {
  await seed()
  const holds = Promise.withResolvers<void>()

  const gesture = inTransaction(async (tx) => {
    const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
    await tx`select id from movement`
    holds.resolve()
    for (let waits = false; !waits; )
      [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (select from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid))) as waits
      `
    return (await tx`update movement set note = 'lunch' where id = ${DINNER} returning id`).length
  })
  await holds.promise
  const migration = migrated(async (tx) => assert.equal((await refundsIn(tx)).length, 3))

  assert.deepEqual(await Promise.all([gesture, migration]), [1, undefined])
})

/** What the migration changes besides rows: where each table is, its keys and its constraints. */
const structure = async () => [
  ...(await db()`
    select conrelid::regclass::text as name, conname, pg_get_constraintdef(oid) as definition, condeferred
    from pg_constraint where conrelid <> 0 order by 1, 2
  `),
  ...(await db()`select schemaname as name, tablename from pg_tables order by 1, 2`),
  ...(await db()`select nspname as name from pg_namespace where nspname !~ '^pg_' order by 1`),
]

test('a migration that never gets its locks leaves nothing behind, and says to run the deployment again', {
  timeout: 30_000,
}, async () => {
  await seed()
  const kept = [...TABLES, 'movement']
  const before = [await structure(), await stored(db(), kept)]
  // Two attempts instead of sixty, which take most of a minute.
  const impatient = SCRIPT.replace('for attempt in 1..60 loop', 'for attempt in 1..2 loop')
  assert.notEqual(impatient, SCRIPT)

  await inTransaction(async (tx) => {
    await tx`select id from advance_share`
    await assert.rejects(
      migrated(async () => {}, impatient),
      /^PostgresError: could not lock the tables of the shares: nothing was changed, run the deployment again$/,
    )
  })

  assert.deepEqual([await structure(), await stored(db(), kept)], before)
})
