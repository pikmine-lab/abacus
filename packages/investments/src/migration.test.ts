import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { after, before, beforeEach, test } from 'node:test'
import { closeDb, db, type Executor, inTransaction, type Transaction } from '@abacus/platform'
import { packageDatabaseUrl } from '@abacus/test-harness/database'

// A database of its own, stopped where 0041 finds it: the package's is already past it.
const packageUrl = process.env.DATABASE_URL ?? ''
const ownUrl = packageDatabaseUrl(process.env.TEST_DATABASE_URL ?? '', 'investments_migration')
const ownName = new URL(ownUrl).pathname.slice(1)

const MIGRATION = '0041_investments.sql'
const folder = new URL('../../../migrations/', import.meta.url)
const read = (file: string) => readFileSync(new URL(file, folder), 'utf8')
const SCRIPT = read(MIGRATION)
const TABLES = ['asset', 'asset_price', 'investment_operation']
const KEPT = [...TABLES, 'commitment', 'movement', 'cash_entry']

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
  await db()`truncate auth_user, market.instrument cascade`
})

after(async () => {
  await connectTo(packageUrl)
  await db().unsafe(`drop database if exists "${ownName}"`)
  await closeDb()
})

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const BROKER = id(2)
const NEIGHBOUR_CHECKING = id(3)
const NEIGHBOUR_BROKER = id(4)
const SHOP = id(5)
const WORLD = id(11)
const HOUSE = id(12)
const WATCHED = id(13)
const NEIGHBOUR_WORLD = id(14)
const PLAN = id(21)
const STOPPED_PLAN = id(22)
const NEIGHBOUR_PLAN = id(23)
const RENT = id(24)
const PLAN_PAID = id(31)
const GROCERIES = id(32)
const NEIGHBOUR_PAID = id(33)
const PLAN_BOUGHT = id(41)
const SOLD_FIRST = id(42)
const BOUGHT_AFTER = id(43)
const DIVIDEND = id(44)
const FEE = id(45)
const NEIGHBOUR_BOUGHT = id(46)
/** The cash entry of an operation, by its id. */
const cashOf = (operation: string) => operation.replace(/00(\d\d)$/, '05$1')

/**
 * A quoted fund two people hold, each through a placement that bought it once; a
 * house share priced by hand, sold on paper before it was bought; an asset only
 * followed; a stopped placement that never ran; a dividend and a fee; a rent that
 * buys nothing.
 */
async function seed(): Promise<void> {
  const operations = [
    [PLAN_BOUGHT, 'holder', BROKER, WORLD, 'buy', 2.5, 654.32, '2026-02-10', PLAN_PAID],
    [SOLD_FIRST, 'holder', BROKER, HOUSE, 'sell', 3, 77.77, '2026-01-05', null],
    [BOUGHT_AFTER, 'holder', BROKER, HOUSE, 'buy', 5, 120, '2026-01-20', null],
    [DIVIDEND, 'holder', BROKER, WORLD, 'dividend', null, 12.34, '2026-03-01', null],
    [FEE, 'holder', BROKER, null, 'fee', null, 1.5, '2026-03-02', null],
    [
      NEIGHBOUR_BOUGHT,
      'neighbour',
      NEIGHBOUR_BROKER,
      NEIGHBOUR_WORLD,
      'buy',
      1,
      250,
      '2026-02-10',
      NEIGHBOUR_PAID,
    ],
  ] as const
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('holder', 'holder', 'holder@test.local', true), ('neighbour', 'neighbour', 'neighbour@test.local', true);
      insert into account (id, user_id, name, behavior) values
        ('${CHECKING}', 'holder', 'Everyday', 'payment'), ('${BROKER}', 'holder', 'Brokerage', 'investment'),
        ('${NEIGHBOUR_CHECKING}', 'neighbour', 'Everyday', 'payment'),
        ('${NEIGHBOUR_BROKER}', 'neighbour', 'Brokerage', 'investment');
      insert into actor (id, user_id, name) values ('${SHOP}', 'holder', 'Corner shop');
      insert into market.instrument (id, kind, price_source, price_source_ref, name)
      values ('${id(91)}', 'fund', 'yahoo', 'WORLD.PA', 'World fund');
      insert into asset (id, user_id, name, instrument_id, nature, manual_price, manual_priced_on) values
        ('${WORLD}', 'holder', 'World', '${id(91)}', null, null, null),
        ('${HOUSE}', 'holder', 'House share', null, 'real_estate', 25.5, '2026-03-01'),
        ('${WATCHED}', 'holder', 'Forest share', null, 'other', null, null),
        ('${NEIGHBOUR_WORLD}', 'neighbour', 'World', '${id(91)}', null, null, null);
      insert into asset_price (asset_id, quoted_on, price) values
        ('${HOUSE}', '2026-01-01', 24), ('${HOUSE}', '2026-03-01', 25.5);

      insert into commitment (id, user_id, kind, label, account_id, amount, period_unit, next_due_on, cancelled_on,
                              target_account_id, target_account_behavior, asset_id) values
        ('${PLAN}', 'holder', 'investment_plan', 'Monthly fund', '${CHECKING}', 700, 'month', '2026-03-10', null,
         '${BROKER}', 'investment', '${WORLD}'),
        ('${STOPPED_PLAN}', 'holder', 'investment_plan', 'House plan', '${CHECKING}', 50, 'month', '2026-03-10', '2026-02-15',
         '${BROKER}', 'investment', '${HOUSE}'),
        ('${NEIGHBOUR_PLAN}', 'neighbour', 'investment_plan', 'Monthly fund', '${NEIGHBOUR_CHECKING}', 250, 'month', '2026-03-10', null,
         '${NEIGHBOUR_BROKER}', 'investment', '${NEIGHBOUR_WORLD}');
      insert into commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on)
      values ('${RENT}', 'holder', 'subscription', 'Rent', '${SHOP}', '${CHECKING}', 900, 'month', '2026-03-01');

      insert into movement (id, user_id, happened_on, amount, source_account_id, target_account_id, commitment_id) values
        ('${PLAN_PAID}', 'holder', '2026-02-10', 700, '${CHECKING}', '${BROKER}', '${PLAN}'),
        ('${NEIGHBOUR_PAID}', 'neighbour', '2026-02-10', 250, '${NEIGHBOUR_CHECKING}', '${NEIGHBOUR_BROKER}', '${NEIGHBOUR_PLAN}');
      insert into commitments.payment (movement_id, commitment_id) values
        ('${PLAN_PAID}', '${PLAN}'), ('${NEIGHBOUR_PAID}', '${NEIGHBOUR_PLAN}');
      insert into movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
      values ('${GROCERIES}', 'holder', '2026-02-02', 33.3, '${CHECKING}', '${SHOP}');
    `)
    .simple()
  for (const [id, userId, accountId, assetId, type, quantity, amount, operatedOn, movementId] of operations) {
    const cash = type === 'sell' || type === 'dividend' ? amount : -amount
    await db()`
      insert into cash_entry (id, user_id, account_id, happened_on, amount)
      values (${cashOf(id)}, ${userId}, ${accountId}, ${operatedOn}, ${cash})
    `
    await db()`
      insert into investment_operation (id, user_id, account_id, asset_id, type, quantity, amount, operated_on,
                                        movement_id, cash_entry_id)
      values (${id}, ${userId}, ${accountId}, ${assetId}, ${type}, ${quantity}, ${amount}, ${operatedOn},
              ${movementId}, ${cashOf(id)})
    `
  }
}

/** Every row of `names`, no schema named, as packages/core reads them. */
async function stored(sql: Executor, names: readonly string[]): Promise<Record<string, string[]>> {
  const rows: Record<string, string[]> = {}
  for (const name of names)
    rows[name] = (await sql`select t::text as row from ${sql(name)} t order by 1`).map(({ row }) => row)
  return rows
}

const plansIn = async (sql: Executor) => [
  ...(await sql`select commitment_id, asset_id from investments.plan order by commitment_id`),
]
const PLANS = [
  { commitmentId: PLAN, assetId: WORLD },
  { commitmentId: STOPPED_PLAN, assetId: HOUSE },
  { commitmentId: NEIGHBOUR_PLAN, assetId: NEIGHBOUR_WORLD },
]

test('an empty database gains the tables of the investments, and public loses them with the last views', async () => {
  await migrated(async (tx) => {
    assert.deepEqual(
      (
        await tx`
          select schemaname || '.' || tablename as name from pg_tables
          where schemaname = 'investments' or tablename = any(${TABLES}) order by 1
        `
      ).map(({ name }) => name),
      [...TABLES, 'plan'].map((table) => `investments.${table}`),
    )
    assert.deepEqual(await plansIn(tx), [])
    assert.deepEqual(
      [
        ...(await tx`
          select schemaname, viewname from pg_views where schemaname not in ('pg_catalog', 'information_schema')
        `),
      ],
      [],
    )
  })
})

test('every row is kept, and is still found by a query that names no schema', async () => {
  await seed()
  const before = await stored(db(), KEPT)
  assert.deepEqual(
    Object.values(before).map((rows) => rows.length),
    [4, 2, 6, 4, 3, 6],
  )
  await migrated(async (tx) => assert.deepEqual(await stored(tx, KEPT), before))
})

test('each scheduled placement is linked to the asset it buys, stopped or not, and nothing else is', async () => {
  await seed()
  await migrated(async (tx) => assert.deepEqual(await plansIn(tx), PLANS))
})

test('what is already over a rule goes through: a sale before its purchase, a holding sold below zero', async () => {
  await seed()
  await db()`update investment_operation set quantity = 1 where id = ${BOUGHT_AFTER}`
  await migrated(async (tx) => {
    const [line] = await tx`
      select sum(case when type = 'buy' then quantity else -quantity end) as held
      from investments.investment_operation where asset_id = ${HOUSE}
    `
    assert.equal(line?.held, '-2.00000000')
  })
})

const planDiffers = (commitment: string) =>
  `user holder: commitment ${commitment} and the asset it buys differ`
const cashDiffers = (operation: string) => `user holder: operation ${operation} and its cash entry differ`

for (const { fault, script, gap } of [
  {
    fault: 'the asset of a placement lost on the way',
    script: `delete from investments.plan where commitment_id = '${STOPPED_PLAN}'`,
    gap: planDiffers(STOPPED_PLAN),
  },
  {
    fault: 'a placement passed to another asset',
    script: `update investments.plan set asset_id = '${WATCHED}' where commitment_id = '${PLAN}'`,
    gap: planDiffers(PLAN),
  },
  {
    fault: 'an asset nobody gave a commitment',
    script: `insert into investments.plan (commitment_id, asset_id) values ('${RENT}', '${WORLD}')`,
    gap: planDiffers(RENT),
  },
  {
    fault: 'a placement that buys nothing',
    script: `
      delete from investments.plan where commitment_id = '${PLAN}';
      update commitments.commitment set asset_id = null where id = '${PLAN}'`,
    gap: `user holder: scheduled placement ${PLAN} buys no asset`,
  },
  {
    fault: 'a placement that buys the asset of someone else',
    script: `
      update commitments.commitment set asset_id = '${WORLD}' where id = '${NEIGHBOUR_PLAN}';
      update investments.plan set asset_id = '${WORLD}' where commitment_id = '${NEIGHBOUR_PLAN}'`,
    gap: `user neighbour: commitment ${NEIGHBOUR_PLAN} buys asset ${WORLD} of someone else`,
  },
  {
    fault: 'an operation on the asset of someone else',
    script: `update investments.investment_operation set asset_id = '${WORLD}' where id = '${NEIGHBOUR_BOUGHT}'`,
    gap: `user neighbour: operation ${NEIGHBOUR_BOUGHT} is about asset ${WORLD} of someone else`,
  },
  {
    fault: 'an operation on the account of someone else',
    script: `
      update investments.investment_operation set account_id = '${BROKER}' where id = '${NEIGHBOUR_BOUGHT}';
      update ledger.cash_entry set account_id = '${BROKER}' where id = '${cashOf(NEIGHBOUR_BOUGHT)}'`,
    gap: `user neighbour: operation ${NEIGHBOUR_BOUGHT} is on account ${BROKER} of someone else`,
  },
  {
    fault: 'an operation paid by the movement of someone else',
    script: `
      update investments.investment_operation set movement_id = '${GROCERIES}' where id = '${NEIGHBOUR_BOUGHT}'`,
    gap: `user neighbour: operation ${NEIGHBOUR_BOUGHT} was paid by movement ${GROCERIES} of someone else`,
  },
  {
    fault: 'an operation without its cash entry',
    script: `
      update investments.investment_operation set cash_entry_id = null where id = '${FEE}';
      delete from ledger.cash_entry where id = '${cashOf(FEE)}'`,
    gap: cashDiffers(FEE),
  },
  {
    fault: 'a cash entry on another account than its operation',
    script: `update ledger.cash_entry set account_id = '${CHECKING}' where id = '${cashOf(DIVIDEND)}'`,
    gap: cashDiffers(DIVIDEND),
  },
  {
    fault: 'a cash entry on another day than its operation',
    script: `update ledger.cash_entry set happened_on = '2026-01-06' where id = '${cashOf(SOLD_FIRST)}'`,
    gap: cashDiffers(SOLD_FIRST),
  },
  {
    fault: 'a cash entry of another amount than its operation',
    script: `update ledger.cash_entry set amount = -654.31 where id = '${cashOf(PLAN_BOUGHT)}'`,
    gap: cashDiffers(PLAN_BOUGHT),
  },
  {
    fault: 'the cash entry of a sale that takes money out',
    script: `update ledger.cash_entry set amount = -amount where id = '${cashOf(SOLD_FIRST)}'`,
    gap: cashDiffers(SOLD_FIRST),
  },
  {
    fault: 'the cash entry of someone else',
    script: `update ledger.cash_entry set user_id = 'neighbour' where id = '${cashOf(FEE)}'`,
    gap: cashDiffers(FEE),
  },
  {
    fault: 'a cash entry that comes from no operation',
    script: `
      insert into ledger.cash_entry (id, user_id, account_id, happened_on, amount)
      values ('${id(599)}', 'holder', '${BROKER}', '2026-03-03', -77.77)`,
    gap: `user holder: cash entry ${id(599)} comes from no operation`,
  },
]) {
  test(`${fault} undoes the whole migration, and the error says which row without saying what it holds`, async () => {
    await seed()
    const before = await stored(db(), KEPT)

    await assert.rejects(
      migrated(async () => {}, withFault(script)),
      (error: Error & { detail?: string }) => {
        const said = `${error.message} ${error.detail ?? ''}`
        assert.match(said, /^reconciliation_gap: /)
        assert.ok(said.includes(gap), said)
        assert.doesNotMatch(
          said,
          /654|77[.,]77|12[.,]34|World|House|Forest|fund|Rent|Brokerage|Everyday|Corner|test\.local/,
        )
        return true
      },
    )

    assert.deepEqual(await stored(db(), KEPT), before)
    assert.deepEqual([...(await db()`select to_regnamespace('investments') as schema`)], [{ schema: null }])
  })
}

test('twenty gaps at most are named, however many there are', async () => {
  await seed()
  await db()`
    insert into cash_entry (user_id, account_id, happened_on, amount)
    select 'holder', ${BROKER}, '2026-02-20', -1 from generate_series(1, 30)
  `
  await assert.rejects(
    migrated(async () => {}),
    (error: Error) => error.message.split('; ').length === 20,
  )
})

/*
 * What the image in service runs, here and after a roll back: none of these
 * statements knows the table of the links.
 */

test('the image in service declares an asset, a price and a placement, and corrects what it buys', async () => {
  await seed()
  await migrated(async (tx) => {
    const [{ id: asset }] = await tx<[{ id: string }]>`
      insert into asset (user_id, name, instrument_id, nature) values ('holder', 'Vineyard', null, 'other')
      returning id, user_id, name, instrument_id, nature, manual_price, manual_priced_on
    `
    await tx`
      update asset set manual_price = '30', manual_priced_on = '2026-03-03', updated_at = now()
      where user_id = 'holder' and id = ${asset}
    `
    await tx`
      insert into asset_price (asset_id, quoted_on, price) values (${asset}, '2026-03-03', '30')
      on conflict (asset_id, quoted_on) do update set price = excluded.price
    `
    const [{ id: plan }] = await tx<[{ id: string }]>`
      insert into commitments.commitment (user_id, kind, direction, label, account_id, target_account_id,
                                          target_account_behavior, amount, period_unit, period_count, next_due_on)
      values ('holder', 'investment_plan', 'outgoing', 'Vines', ${CHECKING}, ${BROKER}, 'investment', 10, 'month', 1, '2026-04-01')
      returning id
    `
    for (const assetId of [asset, WATCHED])
      await tx`
        update commitments.commitment set asset_id = ${assetId}, updated_at = now()
        where user_id = 'holder' and id = ${plan}
      `
    // Left to the next start: the module knows of none of it.
    assert.deepEqual(await plansIn(tx), PLANS)
  })
})

test('the image in service passes a placement to another asset, then forgets the former one', async () => {
  await seed()
  await db()`update commitment set asset_id = ${WATCHED} where id = ${PLAN}`
  await migrated(async (tx) => {
    await tx`
      update commitments.commitment set asset_id = ${HOUSE}, updated_at = now()
      where user_id = 'holder' and id = ${PLAN}
    `
    const { count } = await tx`delete from asset where user_id = 'holder' and id = ${WATCHED}`
    assert.equal(count, 1)
    // Missing until the next start brings the asset the column now names.
    assert.deepEqual(
      await plansIn(tx),
      PLANS.filter(({ commitmentId }) => commitmentId !== PLAN),
    )
  })
})

test('the image in service records, corrects and deletes an operation with the cash it moved', async () => {
  await seed()
  await migrated(async (tx) => {
    const [{ id: operation }] = await tx<[{ id: string }]>`
      insert into investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
      values ('holder', ${BROKER}, ${WORLD}, 'buy', '1', '100', '2026-03-04') returning id
    `
    const [{ id: entry }] = await tx<[{ id: string }]>`
      insert into ledger.cash_entry (user_id, account_id, happened_on, amount)
      values ('holder', ${BROKER}, '2026-03-04', '-100.00') returning id
    `
    await tx`update investment_operation set cash_entry_id = ${entry} where id = ${operation}`
    await tx`
      update investment_operation set amount = '110', note = 'typo', updated_at = now()
      where user_id = 'holder' and id = ${operation}
    `
    await tx`update ledger.cash_entry set amount = '-110.00', updated_at = now() where user_id = 'holder' and id = ${entry}`
    const deleted = await tx`
      delete from investment_operation where user_id = 'holder' and id = ${operation} returning cash_entry_id
    `
    assert.deepEqual([...deleted], [{ cashEntryId: entry }])
    await tx`delete from ledger.cash_entry where user_id = 'holder' and id = ${entry}`
    assert.equal((await tx`select from investments.investment_operation`).length, 6)
  })
})

test('the image in service deletes the transfer of a placement, and the purchase it paid for stays', async () => {
  await seed()
  await migrated(async (tx) => {
    await tx`
      update investment_operation set movement_id = null, updated_at = now()
      where user_id = 'holder' and movement_id = ${PLAN_PAID}
    `
    await tx`delete from ledger.movement where user_id = 'holder' and id = ${PLAN_PAID} returning card_id`
    assert.deepEqual(
      [...(await tx`select movement_id, cash_entry_id from investment_operation where id = ${PLAN_BOUGHT}`)],
      [{ movementId: null, cashEntryId: cashOf(PLAN_BOUGHT) }],
    )
  })
})

/** What the keys, the uniqueness and the constraints that stay refuse, whoever asks. */
for (const { refused, script, code, constraint } of [
  {
    refused: 'a movement deleted under the operation it paid for',
    script: `delete from commitments.payment; delete from movement where id = '${PLAN_PAID}'`,
    code: '23503',
    constraint: 'investment_operation_movement_id_fkey',
  },
  {
    refused: 'an account deleted under its operations',
    script: `
      delete from commitments.payment; update investment_operation set movement_id = null; delete from movement;
      delete from investments.plan; delete from commitment;
      update cash_entry set account_id = '${CHECKING}'; delete from account where id = '${BROKER}'`,
    code: '23503',
    constraint: 'investment_operation_account_id_fkey',
  },
  {
    refused: 'another behavior for an account a placement feeds',
    script: `update account set behavior = 'savings' where id = '${BROKER}'`,
    code: '23503',
    constraint: 'commitment_target_account_id_target_account_behavior_fkey',
  },
  {
    refused: 'an asset forgotten under its operations',
    script: `
      update commitment set asset_id = null; delete from investments.plan;
      delete from asset where id = '${HOUSE}'`,
    code: '23503',
    constraint: 'investment_operation_asset_id_fkey',
  },
  {
    refused: 'an asset forgotten under the placement that buys it',
    script: `
      update investment_operation set asset_id = '${WORLD}' where user_id = 'holder';
      delete from asset where id = '${HOUSE}'`,
    code: '23503',
    constraint: 'commitment_asset_id_fkey',
  },
  {
    refused: 'a placement deleted under what it buys',
    script: `delete from commitment where id = '${STOPPED_PLAN}'`,
    code: '23503',
    constraint: 'plan_commitment_id_fkey',
  },
  {
    refused: 'a second asset for a placement',
    script: `insert into investments.plan (commitment_id, asset_id) values ('${PLAN}', '${WATCHED}')`,
    code: '23505',
    constraint: 'plan_pkey',
  },
  {
    refused: 'two assets of the same name for one person',
    script: `insert into asset (user_id, name, nature) values ('holder', 'forest SHARE', 'other')`,
    code: '23505',
    constraint: 'asset_user_name',
  },
  {
    refused: 'one instrument held twice by one person',
    script: `insert into asset (user_id, name, instrument_id) values ('holder', 'World again', '${id(91)}')`,
    code: '23505',
    constraint: 'asset_user_instrument',
  },
  {
    refused: 'a movement that pays for two operations',
    script: `update investment_operation set movement_id = '${PLAN_PAID}' where id = '${FEE}'`,
    code: '23505',
    constraint: 'investment_operation_movement_unique',
  },
  {
    refused: 'a cash entry for two operations',
    script: `update investment_operation set cash_entry_id = '${cashOf(FEE)}' where id = '${DIVIDEND}'`,
    code: '23505',
    constraint: 'investment_operation_cash_entry_id_key',
  },
  {
    refused: 'an operation that rounds to nothing',
    script: `update investment_operation set amount = 0.004 where id = '${FEE}'`,
    code: '23514',
    constraint: 'investment_operation_amount_check',
  },
  {
    refused: 'a quantity that rounds to nothing',
    script: `update investment_operation set quantity = 0.000000004 where id = '${PLAN_BOUGHT}'`,
    code: '23514',
    constraint: 'investment_operation_quantity_check',
  },
  {
    refused: 'an operation of an unknown type',
    script: `update investment_operation set type = 'split' where id = '${FEE}'`,
    code: '23514',
    constraint: 'investment_operation_type_check',
  },
  {
    refused: 'an asset of an unknown nature',
    script: `update asset set nature = 'art' where id = '${HOUSE}'`,
    code: '23514',
    constraint: 'asset_nature_check',
  },
]) {
  test(`the database still refuses ${refused}`, async () => {
    await seed()
    await migrated(async (tx) => {
      await assert.rejects(
        tx.savepoint((attempt) => attempt.unsafe(script).simple()),
        { code, constraint_name: constraint },
      )
    })
  })
}

/** The tables a page or a gesture takes one after the other, as the queries of the image in service do. */
for (const { held, asked } of [
  { held: 'investment_operation', asked: 'asset' },
  { held: 'asset_price', asked: 'asset' },
  { held: 'asset', asked: 'commitment' },
  { held: 'cash_entry', asked: 'account' },
  { held: 'movement', asked: 'investment_operation' },
  { held: 'advance_share', asked: 'movement' },
  { held: 'financing_installment', asked: 'commitment' },
])
  test(`a page that holds ${held} and asks for ${asked} goes through, and so does the migration`, {
    timeout: 30_000,
  }, async () => {
    await seed()
    const holds = Promise.withResolvers<void>()

    const page = inTransaction(async (tx) => {
      const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
      await tx`select from ${tx(held)}`
      holds.resolve()
      await waitedFor(pid)
      return (await tx`select from ${tx(asked)}`).length > 0
    })
    await holds.promise
    const migration = migrated(async (tx) => assert.deepEqual(await plansIn(tx), PLANS))

    assert.deepEqual(await Promise.all([page, migration]), [true, undefined])
  })

/** Resolves once another connection waits for a lock this one holds. */
async function waitedFor(pid: number): Promise<void> {
  for (let waits = false; !waits; )
    [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
      select exists (select from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid))) as waits
    `
}

for (const { gesture, reads, writes } of [
  {
    gesture: 'reads the operations and then writes one',
    reads: 'investment_operation',
    writes: `update investment_operation set note = 'typo' where id = '${FEE}' returning id`,
  },
  {
    gesture: 'reads the account of an operation and then records it',
    reads: 'account',
    writes: `insert into investment_operation (user_id, account_id, type, amount, operated_on)
             values ('holder', '${BROKER}', 'fee', 2, '2026-03-05') returning id`,
  },
  {
    gesture: 'reads the commitments and then corrects one',
    reads: 'commitment',
    writes: `update commitment set asset_id = '${WATCHED}' where id = '${PLAN}' returning id`,
  },
])
  test(`a gesture that ${gesture} goes through, and so does the migration`, { timeout: 30_000 }, async () => {
    await seed()
    const holds = Promise.withResolvers<void>()
    const undone = inTransaction(async (tx) => {
      const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
      await tx`select from ${tx(reads)}`
      holds.resolve()
      await waitedFor(pid)
      assert.equal((await tx.unsafe(writes)).length, 1)
      throw UNDO
    }).catch((error) => assert.equal(error, UNDO))
    await holds.promise
    const migration = migrated(async (tx) => assert.deepEqual(await plansIn(tx), PLANS))
    await Promise.all([undone, migration])
  })

/** What the migration changes besides rows: where each table is, its keys, its constraints, and the views. */
const structure = async () => [
  ...(await db()`
    select conrelid::regclass::text as name, conname, pg_get_constraintdef(oid) as definition
    from pg_constraint where conrelid <> 0 order by 1, 2
  `),
  ...(await db()`select schemaname as name, tablename from pg_tables order by 1, 2`),
  ...(await db()`select viewname as name, definition from pg_views where schemaname = 'public' order by 1`),
  ...(await db()`select nspname as name from pg_namespace where nspname !~ '^pg_' order by 1`),
]

test('a migration that never gets its locks leaves nothing behind, and says to run the deployment again', {
  timeout: 30_000,
}, async () => {
  await seed()
  const before = [await structure(), await stored(db(), KEPT)]
  // Two attempts instead of sixty, which take most of a minute.
  const impatient = SCRIPT.replace('for attempt in 1..60 loop', 'for attempt in 1..2 loop')
  assert.notEqual(impatient, SCRIPT)

  await inTransaction(async (tx) => {
    await tx`select from investment_operation`
    await assert.rejects(
      migrated(async () => {}, impatient),
      /^PostgresError: could not lock the tables of the investments: nothing was changed, run the deployment again$/,
    )
  })

  assert.deepEqual([await structure(), await stored(db(), KEPT)], before)
})
