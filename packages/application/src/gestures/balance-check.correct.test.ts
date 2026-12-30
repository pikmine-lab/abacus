import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createActivity } from '@abacus/core/services/catalog'
import { declareInvoice } from '@abacus/core/services/invoices'
import { refundShare } from '@abacus/core/services/movements'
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
  movements,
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
async function settled(
  declaredBalance: string,
  links: Links = {},
  actor: Parameters<typeof settleCheckGap>[1]['actor'] = { name: 'Unknown', create: true },
) {
  const check = await recordBalanceCheck(me, { accountId, declaredBalance, checkedOn: '2026-03-31' })
  const { movement } = await settleCheckGap(me, { checkId: check.id, actor })
  await correctMovement(me, { id: movement.id, ...links })
  return { check, adjustmentId: movement.id }
}
const shares = () => ({ refundShares: [{ debtor: { id: friendId }, amount: '40' }] })

/** An activity that charges VAT, and the client its one invoice asks 1000 euros of. */
async function business() {
  const { id: activityId } = await createActivity('first', {
    name: 'Consulting',
    kind: 'business',
    vatRegistered: true,
  })
  const { id: clientId } = await createActor(me, { name: 'Client', activityId })
  const { id: invoiceId } = await declareInvoice('first', {
    activityId,
    actorId: clientId,
    issuedOn: '2026-03-01',
    baseAmount: 1000,
  })
  return { activityId, clientId, invoiceId }
}
type Business = Awaited<ReturnType<typeof business>>
const vat = ({ activityId }: Business) => ({ activityId, vatAmount: '10' })
const payment = ({ invoiceId }: Business) => ({ invoiceId })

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
  const consulting = await business()
  const { check, adjustmentId } = await settled('-60', { ...vat(consulting), ...shares() })
  const corrected = await correctBalanceCheck(me, { id: check.id, declaredBalance: '-120' })
  assert.deepEqual(
    [corrected.adjustment, corrected.check.gap, corrected.check.openGap, corrected.check.adjustmentId],
    ['realigned', eur('-120.00'), eur('0.00'), adjustmentId],
  )
  const [adjustment] = (await movements(me, { ids: [adjustmentId] })).movements
  assert.deepEqual(adjustment?.amount, eur('120.00'))
  assert.equal(adjustment.activityId, consulting.activityId)
  assert.deepEqual(adjustment.vat, eur('10.00'))
  assert.deepEqual(adjustment.shares[0]?.amount, eur('40.00'))
})

test('an adjustment whose gap changed sign keeps its activity and its VAT', async () => {
  const consulting = await business()
  const { check, adjustmentId } = await settled('-60', vat(consulting))
  await correctBalanceCheck(me, { id: check.id, declaredBalance: '80' })
  const [adjustment] = (await movements(me, { ids: [adjustmentId] })).movements
  assert.deepEqual(
    [adjustment?.kind, adjustment?.amount, adjustment?.activityId, adjustment?.vat],
    ['income', eur('80.00'), consulting.activityId, eur('10.00')],
  )
})

type Broken = [
  code: RefusalCode,
  what: string,
  settledAt: string,
  links: (consulting: Business) => Links,
  corrected: string,
]
const BROKEN: Broken[] = [
  ['vat_outside_amount', 'a gap below the VAT inside it', '-60', vat, '-5'],
  ['advance_amount_too_large', 'a gap below the shares it carries', '-60', shares, '-30'],
  ['advance_is_expense', 'an income cannot carry shares', '-60', shares, '60'],
  ['invoice_needs_income', 'an expense cannot pay an invoice', '60', payment, '-60'],
  ['invoice_overpaid', 'a gap above what the invoice asks for', '60', payment, '5000'],
]
for (const [code, what, balance, links, declaredBalance] of BROKEN)
  test(`${code}: ${what}, and the check stays as it was`, async () => {
    const consulting = await business()
    const { check } = await settled(balance, links(consulting), { id: consulting.clientId })
    const stored = await written()
    await assert.rejects(correctBalanceCheck(me, { id: check.id, declaredBalance }), refusal(code))
    assert.deepEqual(await written(), stored)
  })

test('bad_day: a check cannot be moved to a day that does not exist', async () => {
  const { check } = await settled('-60')
  const stored = await written()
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

  // What is still owed does not hold a gap that only widens.
  const wider = await correctBalanceCheck(me, { id, declaredBalance: '-70' })
  assert.equal(wider.adjustment, 'realigned')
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
