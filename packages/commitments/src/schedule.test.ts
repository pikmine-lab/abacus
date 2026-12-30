import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { commitmentOf } from './rows.ts'
import {
  applyRevision,
  financingSchedule,
  planRevision,
  type RevisionLine,
  revisionRateNeeds,
} from './schedule.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'schedule-owner'
const STRANGER = 'schedule-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const SHOP = id(5)
const FINANCING = id(12)
const SUBSCRIPTION = id(11)
const line = (n: number) => id(100 + n)
const movement = (n: number) => id(200 + n)

const day = (text: string) => text as CalendarDate
const TODAY = day('2026-03-15')

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}

beforeEach(async () => {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values ('${CHECKING}', '${OWNER}', 'Everyday', 'payment');
      insert into ledger.actor (id, user_id, name) values ('${SHOP}', '${OWNER}', 'Shop');
      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on)
      values ('${SUBSCRIPTION}', '${OWNER}', 'subscription', 'Netflix', '${SHOP}', '${CHECKING}', 13.49, 'month', '2026-05-01');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

/** A financing of the given lines, in the order of the contract, the lines listed in `paid` settled. */
async function financing(said: [string, number][], paid: number[] = [], currency = 'EUR'): Promise<void> {
  await db()`
    insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, currency, period_unit,
                                        next_due_on, installments_total, total_amount)
    values (${FINANCING}, ${OWNER}, 'financing', 'Sofa', ${SHOP}, ${CHECKING}, ${said[0]![1]}, ${currency}, 'month',
            ${said[0]![0]}, ${said.length}, ${said.reduce((sum, [, amount]) => sum + amount, 0)})
  `
  for (const [index, [dueOn, amount]] of said.entries()) {
    const movementId = paid.includes(index) ? movement(index) : null
    if (movementId)
      await db()`
        insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
        values (${movementId}, ${OWNER}, ${dueOn}, ${amount}, ${CHECKING}, ${SHOP})
      `
    await db()`
      insert into commitments.financing_installment (id, commitment_id, position, due_on, amount, movement_id)
      values (${line(index)}, ${FINANCING}, ${index + 1}, ${dueOn}, ${amount}, ${movementId})
    `
  }
}

const THREE: [string, number][] = [
  ['2026-02-01', 1500],
  ['2026-03-05', 900],
  ['2026-04-05', 600],
]

const keep = (n: number, dueOn: string, amount: string): RevisionLine => ({
  id: line(n),
  dueOn: day(dueOn),
  amount,
})
const added = (dueOn: string, amount: string): RevisionLine => ({ dueOn: day(dueOn), amount })

/** What the application entry does, without the ledger: the movements of the dropped lines go first. */
async function revise(lines: RevisionLine[], commitmentId = FINANCING) {
  return await inTransaction(async (tx) => {
    const revision = await planRevision(tx, OWNER, commitmentId, lines, TODAY)
    for (const movementId of revision.removed) await tx`delete from ledger.movement where id = ${movementId}`
    const commitment = await applyRevision(tx, OWNER, revision, TODAY)
    return { revision, commitment }
  })
}

const schedule = async () =>
  (await financingSchedule(db(), OWNER, FINANCING, TODAY)).map((l) => [
    l.position,
    l.dueOn,
    l.amount,
    l.movementId,
  ])

const summary = async () => {
  const c = await commitmentOf(db(), OWNER, FINANCING, TODAY)
  return [c.installmentsTotal, c.totalAmount, c.amount, c.nextDueOn]
}

const refused =
  (code: RefusalCode) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof Refusal, String(error))
    assert.equal(error.code, code)
    return true
  }

test('the schedule is read in the order of the contract, and only by its owner', async () => {
  await financing([
    ['2026-04-05', 600],
    ['2026-02-01', 1500],
  ])
  assert.deepEqual(
    (await financingSchedule(db(), OWNER, FINANCING, TODAY)).map((l) => l.dueOn),
    ['2026-04-05', '2026-02-01'],
  )
  await assert.rejects(financingSchedule(db(), STRANGER, FINANCING, TODAY), refused('commitment_not_found'))
  assert.equal((await financingSchedule(db(), OWNER, SUBSCRIPTION, TODAY)).length, 0)
})

test('a revision moves a date, changes an amount, and what the financing says follows', async () => {
  await financing(THREE)
  const { revision } = await revise([
    keep(0, '2026-02-01', '1500'),
    keep(1, '2026-03-05', '900'),
    keep(2, '2026-05-05', '400'),
  ])
  assert.deepEqual([revision.removed, revision.corrected], [[], []])
  assert.deepEqual(await schedule(), [
    [1, '2026-02-01', '1500.00', null],
    [2, '2026-03-05', '900.00', null],
    [3, '2026-05-05', '400.00', null],
  ])
  assert.deepEqual(await summary(), [3, '2800.00', '1500.00', '2026-02-01'])
})

test('a revision adds and drops lines, and renumbers what is left in the order given', async () => {
  await financing(THREE)
  await revise([keep(2, '2026-04-05', '600'), keep(0, '2026-02-01', '1500'), added('2026-01-05', '250')])
  assert.deepEqual(
    (await schedule()).map(([position, dueOn]) => [position, dueOn]),
    [
      [1, '2026-04-05'],
      [2, '2026-02-01'],
      [3, '2026-01-05'],
    ],
  )
  // The next one is the oldest still due, wherever it stands in the contract.
  assert.deepEqual(await summary(), [3, '2350.00', '250.00', '2026-01-05'])
})

test('what is paid comes from the movements, not from the rank of the lines', async () => {
  await financing(THREE, [0, 2])
  assert.deepEqual(await summary(), [3, '3000.00', '1500.00', '2026-02-01'])
  await revise([
    added('2026-01-01', '100'),
    keep(0, '2026-02-01', '1500'),
    keep(1, '2026-03-05', '900'),
    keep(2, '2026-04-05', '600'),
  ])
  assert.deepEqual(
    (await schedule()).map(([, dueOn, , movementId]) => [dueOn, movementId]),
    [
      ['2026-01-01', null],
      ['2026-02-01', movement(0)],
      ['2026-03-05', null],
      ['2026-04-05', movement(2)],
    ],
  )
  assert.deepEqual(await summary(), [4, '3100.00', '100.00', '2026-01-01'])
})

test('a paid line revised says what becomes of its movement', async () => {
  await financing(THREE, [0, 1, 2])
  const { revision } = await revise([
    keep(0, '2026-02-01', '1400'),
    keep(1, '2026-03-07', '900.00'),
    added('2026-05-05', '10'),
  ])
  assert.deepEqual(revision.removed, [movement(2)])
  assert.deepEqual(revision.corrected, [
    { movementId: movement(0), edit: { happenedOn: '2026-02-01', amount: '1400' } },
    { movementId: movement(1), edit: { happenedOn: '2026-03-07' } },
  ])
})

test('a paid line of a foreign plan says its new amount in the currency of the plan', async () => {
  await financing(THREE, [0, 1], 'USD')
  const lines = [keep(0, '2026-02-01', '1400'), keep(1, '2026-03-07', '900'), keep(2, '2026-04-05', '600')]
  assert.deepEqual(await revisionRateNeeds(db(), OWNER, FINANCING, lines, TODAY), [
    { currency: 'USD', on: '2026-02-01' },
  ])
  assert.deepEqual(await revisionRateNeeds(db(), STRANGER, FINANCING, lines, TODAY), [])
  const { revision } = await revise(lines)
  assert.deepEqual(revision.corrected, [
    { movementId: movement(0), edit: { happenedOn: '2026-02-01', amount: '1400', currency: 'USD' } },
    { movementId: movement(1), edit: { happenedOn: '2026-03-07' } },
  ])
})

test('a revision refuses what would leave no plan, and what it does not know', async () => {
  await financing(THREE)
  const stored = await schedule()
  const refusals: [RefusalCode, RevisionLine[]][] = [
    ['schedule_empty', []],
    ['installment_not_found', [keep(9, '2026-02-01', '10')]],
    ['installment_repeated', [keep(0, '2026-02-01', '10'), keep(0, '2026-03-01', '10')]],
    ['bad_amount', [keep(0, '2026-02-01', '0')]],
    ['bad_amount', [added('2026-02-01', '-20')]],
    ['bad_amount', [added('2026-02-01', '0.004')]],
    ['bad_amount', [added('2026-02-01', '1e3')]],
    ['bad_amount', [added('2026-02-01', '10000000000')]],
  ]
  for (const [code, lines] of refusals) await assert.rejects(revise(lines), refused(code))
  await assert.rejects(revise([added('2026-02-01', '10')], SUBSCRIPTION), refused('not_a_financing'))
  await assert.rejects(
    inTransaction((tx) => planRevision(tx, STRANGER, FINANCING, [added('2026-02-01', '10')], TODAY)),
    refused('commitment_not_found'),
  )
  assert.deepEqual(await schedule(), stored)

  await revise([added('2026-02-01', '0.005')])
  assert.equal((await schedule())[0]![2], '0.01')
})

test('a schedule past the bound stays revisable, but does not grow', async () => {
  await financing(THREE)
  await db()`
    insert into commitments.financing_installment (commitment_id, position, due_on, amount)
    select ${FINANCING}, n, date '2030-01-01' + n, 1 from generate_series(4, 1601) n
  `
  const all = (await financingSchedule(db(), OWNER, FINANCING, TODAY)).map(({ id, dueOn, amount }) => ({
    id,
    dueOn,
    amount,
  }))
  await assert.rejects(revise([...all, added('2026-05-01', '1')]), refused('schedule_too_long'))
  await revise(all)
  assert.equal((await schedule()).length, 1601)
})
