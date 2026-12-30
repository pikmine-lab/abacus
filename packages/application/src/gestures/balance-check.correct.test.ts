import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createActivity } from '@abacus/core/services/catalog'
import { readMovement, refundShare } from '@abacus/core/services/movements'
import * as ledger from '@abacus/ledger'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  balanceChecks,
  type Context,
  contextFor,
  correctBalanceCheck,
  correctMovement,
  createAccount,
  createActor,
  deleteBalanceCheck,
  Refusal,
  type RefusalCode,
  recordBalanceCheck,
  settleCheckGap,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let me: Context
let accountId: string
let friendId: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  me = await contextFor('first')
  accountId = (await createAccount(me, { name: 'Checking', behavior: 'payment' })).id
  friendId = (await createActor(me, { name: 'Friend' })).id
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const eur = (amount: string) => ({ amount, currency: 'EUR' })

type Links = Omit<Parameters<typeof correctMovement>[1], 'id'>

/** A check of the account, which holds nothing: its gap is the balance declared, and an adjustment settles it. */
async function settled(declaredBalance: string, links: Links = {}) {
  const check = await recordBalanceCheck(me, { accountId, declaredBalance, checkedOn: '2026-03-31' })
  const { movement } = await settleCheckGap(me, {
    checkId: check.id,
    actor: { name: 'Unknown', create: true },
  })
  await correctMovement(me, { id: movement.id, ...links })
  return { check, adjustmentId: movement.id }
}
const shares = () => ({ refundShares: [{ debtor: { id: friendId }, amount: '40' }] })

/** Everything a gesture on a check may change, as the database holds it. */
async function written() {
  const [checks, movements, owed] = await Promise.all([
    db()`select * from ledger.balance_check order by id`,
    db()`select * from ledger.movement order by id`,
    db()`select * from advance_share order by id`,
  ])
  return { checks: [...checks], movements: [...movements], owed: [...owed] }
}

test('what a correction does not state stays, and a null note clears it', async () => {
  const check = await recordBalanceCheck(me, {
    accountId,
    declaredBalance: '-50.1',
    checkedOn: '2026-03-31',
    note: 'read on the phone',
  })
  const { id } = check
  // An interface passes on what it was not given as undefined.
  assert.deepEqual(await correctBalanceCheck(me, { id, declaredBalance: undefined, note: undefined }), {
    check,
    adjustment: 'none',
  })
  assert.deepEqual(
    await correctBalanceCheck(me, { id, declaredBalance: '0', checkedOn: '2026-03-30', note: null }),
    {
      check: {
        ...check,
        checkedOn: '2026-03-30',
        declaredBalance: eur('0.00'),
        gap: eur('0.00'),
        openGap: eur('0.00'),
        note: null,
      },
      adjustment: 'none',
    },
  )
})

test('an adjustment keeps what is tied to it when its check is corrected', async () => {
  const activity = await createActivity('first', {
    name: 'Consulting',
    kind: 'business',
    vatRegistered: true,
  })
  const { check, adjustmentId } = await settled('-60', {
    activityId: activity.id,
    vatAmount: '10',
    ...shares(),
  })
  const corrected = await correctBalanceCheck(me, { id: check.id, declaredBalance: '-120' })
  assert.deepEqual(
    [corrected.adjustment, corrected.check.gap, corrected.check.openGap, corrected.check.adjustmentId],
    ['realigned', eur('-120.00'), eur('0.00'), adjustmentId],
  )
  const adjustment = await readMovement('first', adjustmentId)
  assert.equal(adjustment?.amount, '120.00')
  assert.equal(adjustment.activityId, activity.id)
  assert.equal(adjustment.vatAmount, '10.00')
  assert.equal(adjustment.shares?.[0]?.amount, '40.00')
})

test('a correction refused by what the adjustment is tied to leaves both as they were', async () => {
  const { check } = await settled('-60', shares())
  const stored = await written()
  const refused = (declaredBalance: string, code: RefusalCode) =>
    assert.rejects(correctBalanceCheck(me, { id: check.id, declaredBalance }), refusal(code), declaredBalance)
  await refused('-30', 'advance_amount_too_large')
  await refused('60', 'advance_is_expense')
  await assert.rejects(correctBalanceCheck(me, { id: check.id, checkedOn: '2026-02-31' }), refusal('bad_day'))
  assert.deepEqual(await written(), stored)
})

test('an adjustment someone paid back stays, and so does its check', async () => {
  const { check, adjustmentId } = await settled('-60', shares())
  const { id } = check
  const [share] = await db()<
    [{ id: string }]
  >`select id from advance_share where movement_id = ${adjustmentId}`
  await refundShare('first', share.id, { amount: 15, on: '2026-04-02' })
  const stored = await written()
  await assert.rejects(correctBalanceCheck(me, { id, declaredBalance: '0' }), refusal('refunded_movement'))
  await assert.rejects(deleteBalanceCheck(me, { id }), refusal('refunded_movement'))
  assert.deepEqual(await written(), stored)
})

test('an adjustment that goes takes its shares along, with its check or without', async () => {
  const { check } = await settled('-60', shares())
  const removed = await correctBalanceCheck(me, { id: check.id, declaredBalance: '0' })
  assert.deepEqual([removed.adjustment, removed.check.adjustmentId], ['removed', null])
  const left = await written()
  assert.deepEqual([left.checks.length, left.movements.length, left.owed.length], [1, 0, 0])

  const again = await settled('-60', shares())
  assert.equal(await deleteBalanceCheck(me, { id: again.check.id }), undefined)
  assert.deepEqual(await written(), left)
  assert.equal((await balanceChecks(me, {})).checks.length, 1)
})

/** Comes back once a query waits for a lock that another transaction holds. */
async function someoneWaits(): Promise<void> {
  for (let tries = 0; tries < 500; tries++) {
    const waiting = await db()`
      select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
    `
    if (waiting.length > 0) return
    await wait(10)
  }
  assert.fail('nothing waited for the lock')
}

test('a correction whose account moves meanwhile is cancelled whole', async () => {
  const { check, adjustmentId } = await settled('-60', shares())
  const stored = await written()
  let correcting: Promise<void> | undefined
  await inTransaction(async (tx) => {
    // The correction plans to remove the adjustment, then waits here to release its share.
    await tx`select from advance_share where movement_id = ${adjustmentId} for update`
    correcting = assert.rejects(
      correctBalanceCheck(me, { id: check.id, declaredBalance: '0' }),
      /The account moved/,
    )
    await someoneWaits()
    await ledger.declareMovement(tx, 'first', {
      happenedOn: '2026-03-15' as CalendarDate,
      amount: '10',
      sourceAccountId: accountId,
      targetActorId: friendId,
    })
  })
  await correcting
  const { movements, ...left } = await written()
  assert.deepEqual(left, { checks: stored.checks, owed: stored.owed })
  assert.equal(movements.length, 2)
})
