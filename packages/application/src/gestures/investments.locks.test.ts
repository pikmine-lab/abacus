import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import * as commitmentsModule from '@abacus/commitments'
import { mirrorPlan, planLinks } from '@abacus/core/services/commitmentLinks'
import * as investments from '@abacus/investments'
import * as ledger from '@abacus/ledger'
import { type CalendarDate, closeDb, db, type Executor, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  commitments,
  confirmOccurrence,
  contextFor,
  createAccount,
  createInvestmentPlan,
  deleteMovement,
  editAccount,
  editCommitment,
  Refusal,
  type RefusalCode,
} from '../index.ts'
import { settleCash } from './operation.shared.ts'

/*
 * Two gestures at once on what one of them is about to sell, to forget, to feed or to
 * buy. Each pair is crossed both ways round: the second waits for the first, then finds
 * what it left. It goes through or is refused in words, never by an error of the base.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

const USER = 'first'
const DAY = '2026-02-02' as CalendarDate

let person: Context
let checking: string
let broker: string
let fund: string
let bonds: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values (${USER}, 'first', 'first@test.local', true)
  `
  person = await contextFor(USER)
  checking = (await createAccount(person, { name: 'Checking', behavior: 'payment' })).id
  broker = (await createAccount(person, { name: 'Broker', behavior: 'investment' })).id
  fund = (await investments.declareAsset(db(), USER, { name: 'Fund' })).id
  bonds = (await investments.declareAsset(db(), USER, { name: 'Bonds' })).id
})
after(async () => {
  await empty()
  await closeDb()
})

/** Comes back once that many connections to this database wait for a lock. */
async function waiting(wanted: number): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<{ waits: number }[]>`
      select count(*)::int as waits from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row!.waits >= wanted) return
  }
  assert.fail(`fewer than ${wanted} waited`)
}

/** What a gesture came to: done, or the code it was refused with. Anything else fails the test. */
async function outcome(gesture: Promise<unknown>): Promise<RefusalCode | 'done'> {
  try {
    await gesture
    return 'done'
  } catch (error) {
    if (error instanceof Refusal) return error.code
    throw error
  }
}

/** Starts a gesture while all that another one wrote waits to be kept, and says what it came to. */
async function crossed(
  first: (tx: Executor) => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<RefusalCode | 'done'> {
  let late: Promise<RefusalCode | 'done'> | undefined
  await inTransaction(async (tx) => {
    await first(tx)
    late = outcome(second())
    // It is waited for below: until then, its failure is nobody's.
    late.catch(() => {})
    await waiting(1)
  })
  return (await late) ?? assert.fail('the second gesture never started')
}

/** Runs gestures that hold the same commitment, one right behind the other, in this order. */
async function queued(commitmentId: string, ...gestures: (() => Promise<unknown>)[]) {
  const started: Promise<RefusalCode | 'done'>[] = []
  await inTransaction(async (tx) => {
    await tx`select from commitments.commitment where id = ${commitmentId} for update`
    for (const gesture of gestures) {
      const running = outcome(gesture())
      running.catch(() => {})
      started.push(running)
      await waiting(started.length)
    }
  })
  return await Promise.all(started)
}

// What the entries of the operations and of the assets do, in the transaction given.
const records = (type: 'buy' | 'sell' | 'fee', quantity?: string) => async (tx: Executor) => {
  const said = { accountId: broker, type, amount: '100', operatedOn: DAY }
  const line = quantity === undefined ? said : { ...said, assetId: fund, quantity }
  const { operations, cash } = await investments.recordOperations(tx, USER, [line])
  await settleCash(tx, USER, cash)
  return operations
}
const forgets = (assetId: string) => async (tx: Executor) => {
  await investments.alignPlans(tx, await planLinks(tx, { userId: USER }))
  await investments.stopFollowing(tx, USER, assetId)
}
const turns = (tx: Executor) =>
  ledger.editAccount(
    tx,
    USER,
    broker,
    { behavior: 'savings' },
    { plans: () => commitmentsModule.plansFeeding(tx, USER, broker) },
  )
const alone = (gesture: (tx: Executor) => Promise<unknown>) => () => inTransaction(gesture)

const TERMS = {
  label: 'Monthly fund',
  amount: '100',
  periodUnit: 'month',
  firstDueOn: DAY,
} as const
const plans = () =>
  createInvestmentPlan(person, {
    ...TERMS,
    accountId: checking,
    targetAccountId: broker,
    asset: { id: fund },
  })
const plansIn = async (tx: Executor) => {
  const terms = { ...TERMS, accountId: checking, targetAccountId: broker }
  const { id } = await commitmentsModule.createPlan(tx, USER, terms, person.today)
  await investments.attachPlan(tx, USER, id, fund)
  await mirrorPlan(tx, USER, id, fund)
}
/** As the image that served before this one does: nothing held, and the column alone. */
const plansAsBefore = async (tx: Executor) => {
  await tx`
    insert into commitments.commitment (user_id, kind, label, account_id, target_account_id,
      target_account_behavior, asset_id, amount, period_unit, next_due_on)
    values (${USER}, 'investment_plan', 'Before', ${checking}, ${broker}, 'investment', ${fund}, 100, 'month', ${DAY})
  `
}

const behavior = async () => (await ledger.accountOf(db(), USER, broker)).behavior
const held = async () =>
  (await investments.holdingsOf(await investments.tradesOf(db(), USER), new Map(), DAY)).map(
    ({ quantity }) => quantity,
  )
/** Each operation with its asset, and whether its money and its movement are there. */
const operations = async () =>
  (
    await db()<{ type: string; assetId: string | null; paid: boolean; settled: boolean; amount: string }[]>`
      select type, asset_id, movement_id is not null as paid, cash_entry_id is not null as settled, amount
      from investments.investment_operation order by created_at
    `
  ).map((row) => ({ ...row }))

test('of two sales of all that is held, the second finds nothing left to sell', async () => {
  await alone(records('buy', '10'))()
  assert.equal(await crossed(records('sell', '10'), alone(records('sell', '10'))), 'oversold')
  assert.deepEqual(await held(), [])
})

test('what a placement buys waits for a sale of the same asset, and is sold by one that waits for it', async () => {
  const { commitment } = await plans()
  await alone(records('buy', '10'))()
  const confirms = () => confirmOccurrence(person, { id: commitment.id, quantity: '5' })
  assert.equal(await crossed(records('sell', '10'), confirms), 'done')
  assert.deepEqual(await held(), ['5.00000000'])

  assert.equal(await crossed(records('buy', '5'), alone(records('sell', '10'))), 'done')
  assert.deepEqual(await held(), [])
})

test('an asset is not forgotten under an operation, nor bought once it is', async () => {
  assert.equal(await crossed(records('buy', '1'), alone(forgets(fund))), 'asset_has_operations')
  await db()`delete from investments.investment_operation`
  assert.equal(await crossed(forgets(fund), alone(records('buy', '1'))), 'asset_not_found')
  assert.deepEqual(await operations(), [])
})

test('an asset is not forgotten under a placement that comes to buy it, nor bought once it is', async () => {
  assert.equal(await crossed(plansIn, alone(forgets(fund))), 'asset_has_plans')
  const { commitment } = await plans()
  const buysBonds = () => editCommitment(person, { id: commitment.id, asset: { id: bonds } })
  const buysBondsIn = async (tx: Executor) => {
    await commitmentsModule.holdCommitment(tx, USER, commitment.id, person.today)
    await investments.attachPlan(tx, USER, commitment.id, bonds)
    await mirrorPlan(tx, USER, commitment.id, bonds)
  }
  assert.equal(await crossed(buysBondsIn, alone(forgets(bonds))), 'asset_has_plans')
  await editCommitment(person, { id: commitment.id, asset: { id: fund } })
  assert.equal(await crossed(forgets(bonds), buysBonds), 'asset_not_found')
  assert.equal((await investments.plansOf(db(), USER)).get(commitment.id), fund)
})

test('an account does not turn into another kind under an operation, nor carries one once it has', async () => {
  const turned = () => editAccount(person, { id: broker, behavior: 'savings' })
  assert.equal(await crossed(records('fee'), turned), 'account_has_operations')
  await db()`delete from investments.investment_operation`
  await db()`delete from ledger.cash_entry`
  assert.equal(await crossed(turns, alone(records('fee'))), 'not_an_investment_account')
  assert.equal(await behavior(), 'savings')
})

for (const [how, declares] of [
  ['', plansIn],
  [' by an image that knows only the column', plansAsBefore],
] as const)
  test(`an account does not turn into another kind under a placement declared${how}`, async () => {
    const turned = () => editAccount(person, { id: broker, name: 'Turned', behavior: 'savings' })
    assert.equal(await crossed(declares, turned), 'account_has_plans')
    assert.equal(await behavior(), 'investment')
    await editAccount(person, { id: broker, name: 'Renamed' })
  })

test('a placement does not feed an account that turned into another kind meanwhile', async () => {
  assert.equal(await crossed(turns, plans), 'not_an_investment_account')
  assert.deepEqual((await commitments(person, {})).commitments, [])
})

test('a placement corrected to feed an account keeps it as it is, and finds what it became', async () => {
  const other = await createAccount(person, { name: 'Other', behavior: 'investment' })
  const { commitment } = await createInvestmentPlan(person, {
    ...TERMS,
    accountId: checking,
    targetAccountId: other.id,
    asset: { id: fund },
  })
  const feedsBroker = () => editCommitment(person, { id: commitment.id, targetAccountId: broker })
  const feedsBrokerIn = (tx: Executor) =>
    commitmentsModule.editCommitment(tx, USER, commitment.id, { targetAccountId: broker }, person.today)
  const turned = () => editAccount(person, { id: broker, behavior: 'savings' })
  assert.equal(await crossed(feedsBrokerIn, turned), 'account_has_plans')
  await editCommitment(person, { id: commitment.id, targetAccountId: other.id })
  assert.equal(await crossed(turns, feedsBroker), 'not_an_investment_account')
})

test('a placement confirmed while its asset changes buys the one it had when its turn came', async () => {
  const { commitment } = await plans()
  const { id } = commitment
  const confirms = () => confirmOccurrence(person, { id, quantity: '1' })
  const buys = (assetId: string) => () => editCommitment(person, { id, asset: { id: assetId } })
  assert.deepEqual(await queued(id, confirms, buys(bonds)), ['done', 'done'])
  assert.deepEqual(await queued(id, buys(fund), confirms), ['done', 'done'])
  const bought = { type: 'buy', paid: true, settled: true, amount: '100.00' }
  assert.deepEqual(await operations(), [
    { ...bought, assetId: fund },
    { ...bought, assetId: fund },
  ])
  assert.deepEqual(await queued(id, buys(bonds), confirms), ['done', 'done'])
  assert.equal((await operations()).at(-1)?.assetId, bonds)
  assert.equal((await investments.plansOf(db(), USER)).get(id), bonds)
})

test('a purchase corrected while its transfer is deleted keeps its correction, and loses the transfer', async () => {
  const { commitment } = await plans()
  const correctsIn = (id: string) => async (tx: Executor) => {
    const { cash } = await investments.correctOperation(tx, USER, id, { amount: '90' })
    await settleCash(tx, USER, cash ? [cash] : [])
  }
  const releasesIn = (id: string) => async (tx: Executor) => {
    await ledger.holdMovements(tx, USER, [id], { toDelete: true })
    await investments.releaseMovement(tx, USER, id)
    await commitmentsModule.releaseMovement(tx, USER, id)
    await ledger.deleteMovement(tx, USER, id)
  }
  for (const correctionFirst of [true, false]) {
    const { movement } = await confirmOccurrence(person, { id: commitment.id, quantity: '1' })
    const [row] = await db()<[{ id: string }]>`
      select id from investments.investment_operation where movement_id = ${movement.id}
    `
    const deletes = () => deleteMovement(person, { id: movement.id })
    const came = correctionFirst
      ? await crossed(correctsIn(row.id), deletes)
      : await crossed(releasesIn(movement.id), alone(correctsIn(row.id)))
    assert.equal(came, 'done')
  }
  const left = { type: 'buy', assetId: fund, paid: false, settled: true, amount: '90.00' }
  assert.deepEqual(await operations(), [left, left])
})
