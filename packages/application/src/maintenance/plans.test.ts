import assert from 'node:assert/strict'
import { after, beforeEach, mock, test } from 'node:test'
import { declareAsset } from '@abacus/core/services/investments'
import { plansOf } from '@abacus/investments'
import { closeDb, db, type Executor, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { catchUp, contextFor, createAccount, createInvestmentPlan, editCommitment } from '../index.ts'
import { catchUpPlans } from './plans.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

beforeEach(empty)
after(async () => {
  await empty()
  await closeDb()
})

/** A person with two assets, and a placement that buys the first, which the module knows of. */
async function person(id: string) {
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
  `
  const context = await contextFor(id)
  const everyday = await createAccount(context, { name: 'Everyday', behavior: 'payment' })
  const broker = await createAccount(context, { name: 'Broker', behavior: 'investment' })
  const house = (await declareAsset(id, { name: 'House share' })).id
  const forest = (await declareAsset(id, { name: 'Forest share' })).id
  const plan = async (label: string, assetId = house) => {
    const { commitment } = await createInvestmentPlan(context, {
      label,
      accountId: everyday.id,
      targetAccountId: broker.id,
      asset: { id: assetId },
      amount: '654.32',
      periodUnit: 'month',
      firstDueOn: '2026-01-10',
    })
    return commitment.id
  }
  const known = await plan('Known')
  await db()`
    insert into investments.plan (commitment_id, asset_id) values (${known}, ${house})
    on conflict (commitment_id) do update set asset_id = excluded.asset_id
  `
  return { id, context, house, forest, known, plan }
}
type Person = Awaited<ReturnType<typeof person>>

/** What the image in service leaves behind: a placement whose asset is said on its own row alone. */
async function plannedAlone({ plan }: Person, label: string): Promise<string> {
  const id = await plan(label)
  await db()`delete from investments.plan where commitment_id = ${id}`
  return id
}

const buysAlone = (sql: Executor, commitment: string, asset: string) =>
  sql`update commitments.commitment set asset_id = ${asset} where id = ${commitment}`

test('a placement the module does not know, and one that changed asset, are caught up, once', async () => {
  const first = await person('first')
  const late = await plannedAlone(first, 'Late')
  await buysAlone(db(), first.known, first.forest)

  const caughtUp = new Map([
    [first.known, first.forest],
    [late, first.house],
  ])
  assert.deepEqual(await catchUpPlans(), { created: 1, corrected: 1 })
  assert.deepEqual(await plansOf(db(), 'first'), caughtUp)

  assert.deepEqual(await catchUpPlans(), { created: 0, corrected: 0 })
  assert.deepEqual(await plansOf(db(), 'first'), caughtUp)
})

test('a placement whose former asset was forgotten is caught up with the one it now buys', async () => {
  const first = await person('first')
  await buysAlone(db(), first.known, first.forest)
  await db()`delete from investments.asset where id = ${first.house}`
  assert.deepEqual(await plansOf(db(), 'first'), new Map())
  assert.deepEqual(await catchUpPlans(), { created: 1, corrected: 0 })
  assert.deepEqual(await plansOf(db(), 'first'), new Map([[first.known, first.forest]]))
})

test('a stopped placement is caught up too, since it keeps the asset it bought', async () => {
  const first = await person('first')
  const late = await plannedAlone(first, 'Late')
  await db()`update commitments.commitment set cancelled_on = '2026-01-31' where id = ${late}`
  assert.deepEqual(await catchUpPlans(), { created: 1, corrected: 0 })
  assert.equal((await plansOf(db(), 'first')).get(late), first.house)
})

test('nothing is written when nothing differs, and nothing breaks when nobody invests', async () => {
  assert.deepEqual(await catchUpPlans(), { created: 0, corrected: 0 })
  await person('first')
  assert.deepEqual(await catchUpPlans(), { created: 0, corrected: 0 })
})

/** Waits until a connection to this database waits for a lock. */
async function waiting(): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<{ waits: boolean }[]>`
      select exists (select from pg_stat_activity
                     where datname = current_database() and wait_event_type = 'Lock') as waits
    `
    if (row?.waits) return
  }
  assert.fail('nobody waited')
}

test('two starts at once write each link once', { timeout: 30_000 }, async () => {
  const first = await person('first')
  const late = await plannedAlone(first, 'Late')
  const [one, other] = await Promise.all([catchUpPlans(), catchUpPlans()])
  assert.equal(one.created + other.created, 1)
  assert.equal((await plansOf(db(), 'first')).get(late), first.house)
})

test('a start waits for a placement being corrected, and brings what it then says', {
  timeout: 30_000,
}, async () => {
  const first = await person('first')
  let started: Promise<unknown> | undefined
  await inTransaction(async (tx) => {
    await buysAlone(tx, first.known, first.forest)
    started = catchUpPlans()
    await waiting()
  })
  assert.deepEqual(await started, { created: 0, corrected: 1 })
  assert.equal((await plansOf(db(), 'first')).get(first.known), first.forest)
})

test('a placement corrected during the catch-up waits for it, and is left to the next one', {
  timeout: 30_000,
}, async () => {
  const first = await person('first')
  const late = await plannedAlone(first, 'Late')
  let started: Promise<unknown> | undefined
  let corrected: Promise<unknown> | undefined
  await inTransaction(async (tx) => {
    // Holds the link the catch-up has to write, so that it stops halfway.
    await tx`insert into investments.plan (commitment_id, asset_id) values (${late}, ${first.house})`
    started = catchUpPlans()
    await waiting()
    corrected = editCommitment(first.context, { id: first.known, asset: { id: first.forest } })
    const held = async () => {
      const [row] = await db()<{ waits: number }[]>`
        select count(*)::int as waits from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `
      return row?.waits ?? 0
    }
    while ((await held()) < 2);
  })
  assert.deepEqual(await started, { created: 0, corrected: 0 })
  await corrected
  await catchUpPlans()
  assert.equal((await plansOf(db(), 'first')).get(first.known), first.forest)
})

/** The lines the log writes meanwhile. */
async function logged(work: () => Promise<unknown>): Promise<unknown[]> {
  const write = mock.method(process.stderr, 'write', () => true)
  try {
    await work()
    return write.mock.calls.map(({ arguments: [line] }) => JSON.parse(String(line)))
  } finally {
    write.mock.restore()
  }
}

test('the log names each person concerned once, and nothing of what they buy', async () => {
  await person('first')
  const second = await person('second')
  await plannedAlone(second, 'Late')
  await plannedAlone(second, 'Later')
  const lines = await logged(async () => {
    await catchUpPlans()
    await catchUpPlans()
  })
  assert.deepEqual(lines, [{ event: 'plans_caught_up', userId: 'second' }])
})

test('an interface that starts catches the placements up', async () => {
  const first = await person('first')
  const late = await plannedAlone(first, 'Late')
  await catchUp()
  assert.equal((await plansOf(db(), 'first')).get(late), first.house)
})
