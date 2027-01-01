import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db, type Executor, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { alignPlans, assetsOf, holdAssets, plansOf, tradesOf } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'investments-owner'
const STRANGER = 'investments-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, 'a')}`
const MISSING = id(0)
const CHECKING = id(1)
const BROKER = id(2)
const THEIR_CHECKING = id(3)
const THEIR_BROKER = id(4)
// By name, the one with the highest id comes first.
const FOREST = id(19)
const WORLD = id(11)
const HOUSE = id(12)
const THEIR_WORLD = id(13)
const PLAN = id(21)
const STOPPED_PLAN = id(22)
const THEIR_PLAN = id(23)
const LATE_PLAN = id(24)
const INSTRUMENT = id(91)
const BOUGHT = id(41)
const SOLD = id(42)
const TO_COME = id(43)
const DIVIDEND = id(44)
const FEE = id(45)
const THEIRS = id(46)

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user, market.instrument cascade`
  })
}

beforeEach(async () => {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment'), ('${BROKER}', '${OWNER}', 'Broker', 'investment'),
        ('${THEIR_CHECKING}', '${STRANGER}', 'Everyday', 'payment'), ('${THEIR_BROKER}', '${STRANGER}', 'Broker', 'investment');
      insert into market.instrument (id, kind, price_source, price_source_ref, name)
      values ('${INSTRUMENT}', 'fund', 'yahoo', 'WORLD.PA', 'World fund');
      insert into investments.asset (id, user_id, name, instrument_id, nature, manual_price, manual_priced_on) values
        ('${WORLD}', '${OWNER}', 'World', '${INSTRUMENT}', null, null, null),
        ('${HOUSE}', '${OWNER}', 'House share', null, 'real_estate', 25.5, '2026-03-01'),
        ('${FOREST}', '${OWNER}', 'Forest share', null, 'other', null, null),
        ('${THEIR_WORLD}', '${STRANGER}', 'World', '${INSTRUMENT}', null, null, null);
      insert into commitments.commitment (id, user_id, kind, label, account_id, amount, period_unit, next_due_on, cancelled_on,
                                          target_account_id, target_account_behavior) values
        ('${PLAN}', '${OWNER}', 'investment_plan', 'Fund', '${CHECKING}', 50, 'month', '2026-03-10', null, '${BROKER}', 'investment'),
        ('${STOPPED_PLAN}', '${OWNER}', 'investment_plan', 'House', '${CHECKING}', 50, 'month', '2026-03-10', '2026-02-15', '${BROKER}', 'investment'),
        ('${LATE_PLAN}', '${OWNER}', 'investment_plan', 'Forest', '${CHECKING}', 50, 'month', '2026-03-10', null, '${BROKER}', 'investment'),
        ('${THEIR_PLAN}', '${STRANGER}', 'investment_plan', 'Fund', '${THEIR_CHECKING}', 50, 'month', '2026-03-10', null, '${THEIR_BROKER}', 'investment');
      insert into investments.plan (commitment_id, asset_id) values
        ('${PLAN}', '${WORLD}'), ('${STOPPED_PLAN}', '${HOUSE}'), ('${THEIR_PLAN}', '${THEIR_WORLD}');
      insert into investments.investment_operation (id, user_id, account_id, asset_id, type, quantity, amount, operated_on, created_at) values
        ('${BOUGHT}', '${OWNER}', '${BROKER}', '${WORLD}', 'buy', 2.5, 250, '2026-02-10', '2026-02-10 23:30:00.000001+00'),
        ('${SOLD}', '${OWNER}', '${BROKER}', '${WORLD}', 'sell', 1, 110.4, '2026-02-11', '2026-02-11 08:00:00.000002+02'),
        ('${TO_COME}', '${OWNER}', '${BROKER}', '${HOUSE}', 'buy', 3, 75, '2999-01-01', '2026-02-12 08:00:00+00'),
        ('${DIVIDEND}', '${OWNER}', '${BROKER}', '${WORLD}', 'dividend', null, 12, '2026-02-13', now()),
        ('${FEE}', '${OWNER}', '${BROKER}', null, 'fee', null, 2, '2026-02-14', now()),
        ('${THEIRS}', '${STRANGER}', '${THEIR_BROKER}', '${THEIR_WORLD}', 'buy', 1, 100, '2026-02-10', now());
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

const refused = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const idsOf = (rows: readonly { id: string }[]) => rows.map((row) => row.id)

test('the assets of a person are read by name, each as it was stated', async () => {
  assert.deepEqual(
    [...(await assetsOf(db(), OWNER))],
    [
      {
        id: FOREST,
        name: 'Forest share',
        instrumentId: null,
        nature: 'other',
        manualPrice: null,
        manualPricedOn: null,
      },
      {
        id: HOUSE,
        name: 'House share',
        instrumentId: null,
        nature: 'real_estate',
        manualPrice: '25.50000000',
        manualPricedOn: '2026-03-01',
      },
      {
        id: WORLD,
        name: 'World',
        instrumentId: INSTRUMENT,
        nature: null,
        manualPrice: null,
        manualPricedOn: null,
      },
    ],
  )
})

test('assets are read by their ids too, without those that are missing or someone else’s', async () => {
  assert.deepEqual(idsOf(await assetsOf(db(), OWNER, [WORLD, THEIR_WORLD, MISSING, FOREST])), [FOREST, WORLD])
  assert.deepEqual([...(await assetsOf(db(), OWNER, []))], [])
  assert.deepEqual(idsOf(await assetsOf(db(), STRANGER)), [THEIR_WORLD])
})

test('held assets come each once, by ascending id, whatever order and case they are named in', async () => {
  for (const how of ['use', 'drop'] as const)
    await inTransaction(async (tx) => {
      const held = await holdAssets(tx, OWNER, [FOREST, WORLD.toUpperCase(), FOREST], how)
      assert.deepEqual(idsOf(held), [WORLD, FOREST])
      assert.deepEqual(held[0], (await assetsOf(tx, OWNER, [WORLD]))[0])
    })
  assert.deepEqual([...(await inTransaction((tx) => holdAssets(tx, OWNER, [])))], [])
})

test('an asset that is missing or someone else’s is refused alike, and holds nothing back', async () => {
  for (const unknown of [MISSING, THEIR_WORLD])
    for (const how of ['use', 'drop'] as const)
      await assert.rejects(
        inTransaction((tx) => holdAssets(tx, OWNER, [WORLD, unknown], how)),
        (error) => refused('asset_not_found')(error) && (error as Error).message.includes(unknown),
      )
})

test('the trades are the purchases and the sales, those to come included, with the moment of each', async () => {
  const trades = (await tradesOf(db(), OWNER)).toSorted((a, b) => (a.id < b.id ? -1 : 1))
  assert.deepEqual(trades, [
    {
      id: BOUGHT,
      accountId: BROKER,
      assetId: WORLD,
      type: 'buy',
      quantity: '2.50000000',
      amount: '250.00',
      operatedOn: '2026-02-10',
      recordedAt: '2026-02-10T23:30:00.000001Z',
    },
    {
      id: SOLD,
      accountId: BROKER,
      assetId: WORLD,
      type: 'sell',
      quantity: '1.00000000',
      amount: '110.40',
      operatedOn: '2026-02-11',
      recordedAt: '2026-02-11T06:00:00.000002Z',
    },
    {
      id: TO_COME,
      accountId: BROKER,
      assetId: HOUSE,
      type: 'buy',
      quantity: '3.00000000',
      amount: '75.00',
      operatedOn: '2999-01-01',
      recordedAt: '2026-02-12T08:00:00.000000Z',
    },
  ])
})

test('the trades of some assets are read alone, never those of someone else', async () => {
  const among = async (...assetIds: string[]) => idsOf(await tradesOf(db(), OWNER, { assetIds })).sort()
  assert.deepEqual(await among(WORLD, THEIR_WORLD), [BOUGHT, SOLD])
  assert.deepEqual(await among(THEIR_WORLD, FOREST, MISSING), [])
  assert.deepEqual(await among(), [])
})

test('what each placement buys is read by commitment, stopped or not, never for someone else', async () => {
  const all = new Map([
    [PLAN, WORLD],
    [STOPPED_PLAN, HOUSE],
  ])
  assert.deepEqual(await plansOf(db(), OWNER), all)
  assert.deepEqual(
    await plansOf(db(), OWNER, [STOPPED_PLAN, THEIR_PLAN, LATE_PLAN, MISSING]),
    new Map([[STOPPED_PLAN, HOUSE]]),
  )
  assert.deepEqual(await plansOf(db(), OWNER, []), new Map())
  assert.deepEqual(await plansOf(db(), STRANGER), new Map([[THEIR_PLAN, THEIR_WORLD]]))
})

test('placements are brought to the asset they are said to buy: missing, different, then unchanged', async () => {
  const links = [
    { commitmentId: LATE_PLAN, assetId: FOREST },
    { commitmentId: STOPPED_PLAN, assetId: WORLD },
  ]
  const align = (said: typeof links) => inTransaction((tx) => alignPlans(tx, said))
  assert.deepEqual(await align(links), { created: 1, corrected: 1 })
  const aligned = new Map([
    // Not named above: left as it is.
    [PLAN, WORLD],
    [STOPPED_PLAN, WORLD],
    [LATE_PLAN, FOREST],
  ])
  assert.deepEqual(await plansOf(db(), OWNER), aligned)
  assert.deepEqual(await align(links), { created: 0, corrected: 0 })
  assert.deepEqual(await align([]), { created: 0, corrected: 0 })
  assert.deepEqual(await plansOf(db(), OWNER), aligned)
  assert.deepEqual(await plansOf(db(), STRANGER), new Map([[THEIR_PLAN, THEIR_WORLD]]))
})

/** What `second` gives, started once `first` has written; `then` runs, and `first` commits, once it waits. */
async function meanwhile<T>(
  first: (tx: Executor) => Promise<unknown>,
  second: (tx: Executor) => Promise<T>,
  then: (tx: Executor) => Promise<unknown> = async () => {},
): Promise<T> {
  let started: Promise<T> | undefined
  await inTransaction(async (tx) => {
    const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
    await first(tx)
    started = inTransaction(second)
    // Awaited below: until then, a failure of the first one is the one to report.
    let ended = false
    started.then(
      () => (ended = true),
      () => (ended = true),
    )
    for (let waits = false; !waits; ) {
      assert.ok(!ended, 'the second one did not wait for the first')
      ;[{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (select from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid))) as waits
      `
    }
    await then(tx)
  })
  return (await started) ?? assert.fail('the second one never started')
}

const TIMEOUT = { timeout: 20_000 }

const buyMore = (sql: Executor) => sql`
  insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
  values (${OWNER}, ${BROKER}, ${WORLD}, 'buy', 4, 400, '2026-02-15')
`

test(
  'a gesture that holds an asset waits for the other one, then reads what it recorded',
  TIMEOUT,
  async () => {
    const trades = await meanwhile(
      async (tx) => {
        await holdAssets(tx, OWNER, [WORLD])
        await buyMore(tx)
      },
      async (tx) => {
        await holdAssets(tx, OWNER, [WORLD])
        return await tradesOf(tx, OWNER, { assetIds: [WORLD] })
      },
    )
    assert.equal(trades.length, 3)
  },
)

test('assets are held by ascending id, whatever order they are named in', TIMEOUT, async () => {
  await meanwhile(
    (tx) => holdAssets(tx, OWNER, [WORLD]),
    async (tx) => idsOf(await holdAssets(tx, OWNER, [FOREST, WORLD])),
    // Were the other one holding it already, each would wait for the other.
    (tx) => holdAssets(tx, OWNER, [FOREST]),
  )
})

test('an asset being dropped is waited for, then not found', TIMEOUT, async () => {
  await assert.rejects(
    meanwhile(
      (tx) => holdAssets(tx, OWNER, [FOREST], 'drop'),
      (tx) => holdAssets(tx, OWNER, [FOREST]),
      (tx) => tx`delete from investments.asset where id = ${FOREST}`,
    ),
    refused('asset_not_found'),
  )
})

test(
  'an asset held to be dropped is named by nobody else until then, one held to be used still is',
  TIMEOUT,
  async () => {
    const added = (tx: Executor) => buyMore(tx).then(({ count }) => count)
    assert.equal(await meanwhile((tx) => holdAssets(tx, OWNER, [WORLD], 'drop'), added), 1)
    await inTransaction(async (tx) => {
      await holdAssets(tx, OWNER, [WORLD])
      // Would wait for this transaction, and the test with it, if the key needed the same lock.
      await inTransaction(async (other) => {
        await other`set local lock_timeout = '2s'`
        assert.equal(await added(other), 1)
      })
    })
  },
)

test('two starts that align the same placement write it once', TIMEOUT, async () => {
  const late = [{ commitmentId: LATE_PLAN, assetId: FOREST }]
  const second = await meanwhile(
    (tx) => alignPlans(tx, late),
    (tx) => alignPlans(tx, late),
  )
  assert.deepEqual(second, { created: 0, corrected: 0 })
  assert.equal((await plansOf(db(), OWNER)).get(LATE_PLAN), FOREST)
})
