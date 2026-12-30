import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import { DomainError } from '../src/domain/errors.ts'
import { createAccount } from '../src/services/accounts.ts'
import { createActor } from '../src/services/actors.ts'
import {
  correctBalanceCheck,
  createAdjustment,
  deleteBalanceCheck,
  latestCheck,
  listChecks,
  recordBalanceCheck,
} from '../src/services/balanceChecks.ts'
import { createActivity } from '../src/services/catalog.ts'
import { declareInvoice } from '../src/services/invoices.ts'
import {
  type CorrectMovementInput,
  correctMovement,
  readMovement,
  refundShare,
} from '../src/services/movements.ts'
import { seedUser, setupDb, shareOf, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const refused = (code: string) => (e: unknown) => e instanceof DomainError && e.code === code

async function fixture() {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const unknown = await createActor(user, { name: 'Unknown' })
  const friend = await createActor(user, { name: 'Friend' })
  const activity = await createActivity(user, { name: 'Consulting', kind: 'business', vatRegistered: true })
  const client = await createActor(user, { name: 'Client', activityId: activity.id })
  const invoice = await declareInvoice(user, {
    activityId: activity.id,
    actorId: client.id,
    issuedOn: '2026-03-01',
    baseAmount: 1000,
  })
  return { user, account, unknown, friend, activity, client, invoice }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

/** A check of an account that holds nothing, so its gap is the balance declared, and what settles it. */
async function settled(f: Fixture, balance: number, links: CorrectMovementInput, actorId = f.unknown.id) {
  const { check } = await recordBalanceCheck(f.user, f.account.id, balance, '2026-03-31')
  const adjustment = await createAdjustment(f.user, check.id, { actorId })
  await correctMovement(f.user, adjustment.id, links)
  return { checkId: check.id, adjustmentId: adjustment.id }
}

/** Everything a gesture on a check may change, as the database holds it. */
async function written() {
  const [checks, movements, shares] = await Promise.all([
    db()`select * from balance_check order by id`,
    db()`select * from movement order by id`,
    db()`select * from advance_share order by id`,
  ])
  return { checks: [...checks], movements: [...movements], shares: [...shares] }
}

test('an adjustment keeps what is tied to it when its check is corrected', async () => {
  const f = await fixture()
  const { checkId, adjustmentId } = await settled(f, -60, {
    activityId: f.activity.id,
    vatAmount: 10,
    refundShares: [{ debtorActorId: f.friend.id, amount: 40 }],
  })
  const corrected = await correctBalanceCheck(f.user, checkId, { declaredBalance: -120 })
  assert.equal(corrected.adjustment, 'realigned')
  const adjustment = await readMovement(f.user, adjustmentId)
  assert.equal(adjustment?.amount, '120.00')
  assert.equal(adjustment.activityId, f.activity.id)
  assert.equal(adjustment.vatAmount, '10.00')
  assert.equal(adjustment.shares?.[0]?.amount, '40.00')
})

test('an adjustment whose gap changed sign keeps its activity and its VAT', async () => {
  const f = await fixture()
  const { checkId, adjustmentId } = await settled(f, -60, { activityId: f.activity.id, vatAmount: 10 })
  await correctBalanceCheck(f.user, checkId, { declaredBalance: 80 })
  const adjustment = await readMovement(f.user, adjustmentId)
  assert.deepEqual(
    [adjustment?.kind, adjustment?.amount, adjustment?.activityId, adjustment?.vatAmount],
    ['income', '80.00', f.activity.id, '10.00'],
  )
})

type Broken = [
  code: string,
  what: string,
  settledAt: number,
  links: (f: Fixture) => CorrectMovementInput,
  corrected: number,
]
const shares = (f: Fixture) => ({ refundShares: [{ debtorActorId: f.friend.id, amount: 40 }] })
const vat = (f: Fixture) => ({ activityId: f.activity.id, vatAmount: 10 })
const payment = (f: Fixture) => ({ invoiceId: f.invoice.id })
const BROKEN: Broken[] = [
  ['vat_outside_amount', 'a gap below the VAT inside it', -60, vat, -5],
  ['advance_amount_too_large', 'a gap below the shares it carries', -60, shares, -30],
  ['advance_is_expense', 'an income cannot carry shares', -60, shares, 60],
  ['invoice_needs_income', 'an expense cannot pay an invoice', 60, payment, -60],
  ['invoice_overpaid', 'a gap above what the invoice asks for', 60, payment, 5000],
]
for (const [code, what, balance, links, declaredBalance] of BROKEN)
  test(`${code}: ${what}, and the check stays as it was`, async () => {
    const f = await fixture()
    const { checkId } = await settled(f, balance, links(f), f.client.id)
    const stored = await written()
    await assert.rejects(correctBalanceCheck(f.user, checkId, { declaredBalance }), refused(code))
    assert.deepEqual(await written(), stored)
  })

test('refunded_movement: an adjustment someone paid back stays, and so does its check', async () => {
  const f = await fixture()
  const { checkId, adjustmentId } = await settled(f, -60, shares(f))
  await refundShare(f.user, await shareOf(adjustmentId), { amount: 15, on: '2026-04-02' })
  const stored = await written()
  await assert.rejects(
    correctBalanceCheck(f.user, checkId, { declaredBalance: 0, note: 'misread' }),
    refused('refunded_movement'),
  )
  await assert.rejects(deleteBalanceCheck(f.user, checkId), refused('refunded_movement'))
  assert.deepEqual(await written(), stored)

  // What is still owed does not hold a gap that only widens.
  const wider = await correctBalanceCheck(f.user, checkId, { declaredBalance: -70 })
  assert.equal(wider.adjustment, 'realigned')
})

test('an adjustment that goes takes its shares along, with its check or without', async () => {
  const f = await fixture()
  const { checkId } = await settled(f, -60, shares(f))
  const removed = await correctBalanceCheck(f.user, checkId, { declaredBalance: 0 })
  assert.deepEqual([removed.adjustment, removed.adjustmentId], ['removed', null])
  const left = await written()
  assert.deepEqual([left.checks.length, left.movements.length, left.shares.length], [1, 0, 0])

  const again = await settled(f, -60, shares(f))
  await deleteBalanceCheck(f.user, again.checkId)
  assert.deepEqual(await written(), left)
})

test('an adjustment belongs to the activity of its actor', async () => {
  const f = await fixture()
  const { check } = await recordBalanceCheck(f.user, f.account.id, 60, '2026-03-31')
  const adjustment = await createAdjustment(f.user, check.id, { actorId: f.client.id })
  assert.equal(adjustment.activityId, f.activity.id)
  assert.equal(adjustment.note, 'Balance adjustment')
})

test('a check reads the same whichever way it is reached, its gap as a number', async () => {
  const { user, account, unknown } = await fixture()
  const { id: checkId, ...recorded } = (
    await recordBalanceCheck(user, account.id, -50.1, '2026-03-31', 'read on the phone')
  ).check
  const stated = {
    userId: user,
    accountId: account.id,
    checkedOn: '2026-03-31',
    declaredBalance: '-50.10',
    computedBalance: '0.00',
    note: 'read on the phone',
  }
  assert.partialDeepStrictEqual(recorded, stated)
  const open = { check: { id: checkId, ...stated }, gap: -50.1, openGap: -50.1, adjustmentId: null }
  assert.partialDeepStrictEqual(await latestCheck(user, account.id), open)
  assert.partialDeepStrictEqual(await correctBalanceCheck(user, checkId, {}), { ...open, adjustment: 'none' })

  const { id: adjustmentId } = await createAdjustment(user, checkId, { actorId: unknown.id })
  const [listed, ...others] = await listChecks(user, account.id)
  assert.partialDeepStrictEqual(listed, { ...open, openGap: 0, adjustmentId })
  assert.deepEqual(others, [])
  const cleared = await correctBalanceCheck(user, checkId, { note: null })
  assert.partialDeepStrictEqual(cleared, { gap: -50.1, openGap: 0, adjustmentId, adjustment: 'realigned' })
  assert.equal(cleared.check.note, null)
})

test('checks are listed most recent first, fifty of every account unless told otherwise', async () => {
  const { user, account } = await fixture()
  const savings = await createAccount({ userId: user, name: 'Savings', behavior: 'savings' })
  assert.equal(await latestCheck(user, savings.id), null)
  await db()`
    insert into balance_check (user_id, account_id, checked_on, declared_balance, computed_balance)
    select ${user}, a, date '2026-01-01' + n, 0, 0
    from unnest(${[account.id, savings.id]}::uuid[]) a, generate_series(1, 30) n
  `
  const all = await listChecks(user)
  assert.equal(all.length, 50)
  assert.equal(all[0]?.check.checkedOn, '2026-01-31')
  assert.equal((await listChecks(user, undefined, 100)).length, 60)
  assert.deepEqual(
    (await listChecks(user, savings.id, 2)).map(({ check }) => [check.accountId, check.checkedOn]),
    [
      [savings.id, '2026-01-31'],
      [savings.id, '2026-01-30'],
    ],
  )
  assert.equal((await latestCheck(user, savings.id))?.check.checkedOn, '2026-01-31')
})

test('the check of someone else is refused as a missing one', async () => {
  const f = await fixture()
  const { check } = await recordBalanceCheck(f.user, f.account.id, 60, '2026-03-31')
  const stranger = await seedUser('user-2')
  const missing = refused('check_not_found')
  await assert.rejects(correctBalanceCheck(stranger, check.id, { declaredBalance: 0 }), missing)
  await assert.rejects(createAdjustment(stranger, check.id, { actorId: f.unknown.id }), missing)
  await assert.rejects(deleteBalanceCheck(stranger, check.id), missing)
  await assert.rejects(recordBalanceCheck(stranger, f.account.id, 0), refused('account_not_found'))
  assert.deepEqual(await listChecks(stranger, f.account.id), [])
})
