import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { balanceSeries } from './balance.ts'
import {
  type CheckEdit,
  checkOf,
  correctBalanceCheck,
  deleteBalanceCheck,
  latestChecks,
  listChecks,
  planCheckCorrection,
  recordBalanceCheck,
  settleCheckGap,
} from './checks.ts'
import { correctMovement, declareMovement, deleteMovement, getMovements } from './movements.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'checks-owner'
const STRANGER = 'checks-stranger'
const USERS = [OWNER, STRANGER]

async function emptyChecks(): Promise<void> {
  for (const table of ['movement', 'balance_check'])
    await db()`delete from ledger.${db()(table)} where user_id in ${db()(USERS)}`
}

async function empty(): Promise<void> {
  await emptyChecks()
  for (const table of ['category', 'actor', 'account'])
    await db()`delete from ledger.${db()(table)} where user_id in ${db()(USERS)}`
  await db()`delete from auth_user where id in ${db()(USERS)}`
}

const ids = { checking: '', savings: '', employer: '', unknown: '', misc: '' }

before(async () => {
  await empty()
  for (const id of USERS)
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  const add = async (table: string, row: Record<string, string>) => {
    const [added] = await db()<[{ id: string }]>`
      insert into ledger.${db()(table)} ${db()({ userId: OWNER, ...row })} returning id
    `
    return added.id
  }
  ids.checking = await add('account', { name: 'Checking', behavior: 'payment' })
  ids.savings = await add('account', { name: 'Savings', behavior: 'savings' })
  ids.employer = await add('actor', { name: 'Employer' })
  ids.unknown = await add('actor', { name: 'Unknown' })
  ids.misc = await add('category', { name: 'Misc' })
})
beforeEach(emptyChecks)
after(async () => {
  await empty()
  await closeDb()
})

const day = (raw: string) => raw as CalendarDate
const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const check = (declaredBalance: string, on: string, accountId = ids.checking) =>
  recordBalanceCheck(db(), OWNER, { accountId, declaredBalance, checkedOn: day(on) })
const settle = (id: string, actorId = ids.unknown) => settleCheckGap(db(), OWNER, id, { actorId })
const correct = (id: string, input: CheckEdit) => correctBalanceCheck(db(), OWNER, id, input)
const latest = async (accountId = ids.checking, today = '2026-04-01') =>
  (await latestChecks(db(), OWNER, day(today))).get(accountId)

const salary = (amount = '1000', over: { ghost?: boolean } = {}) =>
  declareMovement(db(), OWNER, {
    happenedOn: day('2026-03-01'),
    amount,
    sourceActorId: ids.employer,
    targetAccountId: ids.checking,
    ...over,
  })

async function reread(id: string) {
  const [movement] = await getMovements(db(), OWNER, [id])
  return movement ?? assert.fail('the movement is gone')
}

async function movements(): Promise<number> {
  return (await db()`select from ledger.movement where user_id = ${OWNER}`).length
}

test('a balance check exposes the gap and an adjustment settles it', async () => {
  await salary()

  // Reality says 950: 50 of spending was never declared.
  const result = await check('950', '2026-03-31')
  assert.equal(result.gap, '-50.00')

  const adjustment = await settle(result.id)
  assert.equal(adjustment.kind, 'expense')
  assert.equal(adjustment.amount, '50.00')
  assert.equal(adjustment.balanceCheckId, result.id)

  // After the adjustment the same declared balance matches.
  const again = await check('950', '2026-03-31')
  assert.equal(again.gap, '0.00')
  await assert.rejects(settle(again.id), refusal('no_gap'))
})

test('a settled gap stops asking for anything, without erasing what it found', async () => {
  await salary()
  const { id, openGap } = await check('950', '2026-03-31')
  assert.equal(openGap, '-50.00')

  // The computed side stays frozen at what the app said that day, so the gap
  // survives the settling: only the open one closes.
  const adjustment = await settle(id)
  const after = await latest()
  assert.equal(after?.gap, '-50.00')
  assert.equal(after.openGap, '0.00')
  assert.equal(after.adjustmentId, adjustment.id)

  // Removing the adjustment leaves the gap unexplained again.
  await deleteMovement(db(), OWNER, adjustment.id)
  const reopened = await latest()
  assert.equal(reopened?.openGap, '-50.00')
  assert.equal(reopened.adjustmentId, null)
})

test('correcting a check re-checks it, and its adjustment follows', async () => {
  await salary()
  const { id } = await check('950', '2026-03-31')
  const adjustment = await settle(id)

  // The real balance was 900, not 950: the gap widens and the adjustment with
  // it, recomputed against the history minus that very adjustment.
  const wider = await correct(id, { declaredBalance: '900' })
  assert.equal(wider.check.gap, '-100.00')
  assert.equal(wider.check.adjustmentId, adjustment.id)
  assert.equal((await reread(adjustment.id)).amount, '100.00')

  // 1050 instead: the money was missing the other way, so the adjustment flips.
  const flipped = await correct(id, { declaredBalance: '1050' })
  assert.equal(flipped.check.gap, '50.00')
  const income = await reread(adjustment.id)
  assert.equal(income.kind, 'income')
  assert.equal(income.amount, '50.00')
  assert.equal(income.sourceActorId, ids.unknown)
  assert.equal(income.targetAccountId, ids.checking)
  assert.deepEqual(flipped.adjustment, income)

  // Nothing left to settle: the adjustment goes, it had no other reason to be.
  const settled = await correct(id, { declaredBalance: '1000' })
  assert.equal(settled.check.gap, '0.00')
  assert.equal(settled.check.adjustmentId, null)
  assert.equal(settled.adjustment, null)
  assert.equal(await movements(), 1)
})

test('correcting the date of a check moves its adjustment to that date', async () => {
  await salary()
  await declareMovement(db(), OWNER, {
    happenedOn: day('2026-04-05'),
    amount: '200',
    sourceAccountId: ids.checking,
    targetActorId: ids.employer,
  })
  const { id } = await check('950', '2026-03-31')
  const adjustment = await settle(id)

  // The balance was read on 30 April, not 31 March: the books say 800 then, so
  // the 950 declared means 150 of inflows are missing.
  const moved = await correct(id, { checkedOn: day('2026-04-30') })
  assert.equal(moved.check.computedBalance, '800.00')
  assert.equal(moved.check.gap, '150.00')
  const row = await reread(adjustment.id)
  assert.equal(row.happenedOn, '2026-04-30')
  assert.equal(row.kind, 'income')
  assert.equal(row.amount, '150.00')
})

test('a check is settled once, and deleting it takes its adjustment along', async () => {
  const { id } = await check('-40', '2026-06-30')
  await settle(id)
  await assert.rejects(settle(id), refusal('check_already_settled'))

  await deleteBalanceCheck(db(), OWNER, id)
  assert.deepEqual((await listChecks(db(), OWNER, { accountId: ids.checking, limit: 50 })).checks, [])
  assert.equal(await movements(), 0)
  await assert.rejects(correct(id, { declaredBalance: '0' }), refusal('check_not_found'))
})

test('a balance check note holds 500 characters at most, recorded as corrected', async () => {
  const noted = (note: string) =>
    recordBalanceCheck(db(), OWNER, {
      accountId: ids.checking,
      declaredBalance: '0',
      checkedOn: day('2026-03-31'),
      note,
    })
  const tooLong = 'x'.repeat(501)
  await assert.rejects(noted(tooLong), refusal('note_too_long'))
  const { id } = await noted('x'.repeat(500))
  await assert.rejects(correct(id, { note: tooLong }), refusal('note_too_long'))
  // A character is what the person sees, however many units write it.
  assert.equal((await noted('🧾'.repeat(500))).note, '🧾'.repeat(500))
})

test('a ghost movement is still money on the account, so the check sees it', async () => {
  await salary('3200', { ghost: true })
  const on = day('2026-03-01')
  const series = await balanceSeries(db(), OWNER, { from: on, to: on })
  assert.equal(series.find((p) => p.accountId === ids.checking)?.balance, '3200.00')
  // The bank says 3200 too: a check that skipped ghosts would report a gap
  // here, and would miss a genuinely forgotten entry elsewhere.
  assert.equal((await check('3200', '2026-03-01')).gap, '0.00')
})

test('a gap is exact, against a balance kept to the cent', async () => {
  await salary('0.10')
  await salary('0.20')
  assert.equal((await check('0.3', '2026-03-31')).gap, '0.00')
  const rounded = await check('-1.005', '2026-03-31')
  assert.deepEqual([rounded.declaredBalance, rounded.gap], ['-1.01', '-1.31'])
})

test('invalid_input: a balance the column cannot hold is refused, once rounded', async () => {
  assert.equal((await check('-9999999999.99', '2026-03-31')).declaredBalance, '-9999999999.99')
  await assert.rejects(check('9999999999.995', '2026-03-31'), refusal('invalid_input'))
  const { id } = await check('0', '2026-03-31')
  await assert.rejects(correct(id, { declaredBalance: '-10000000000' }), refusal('invalid_input'))
})

test('an adjustment says what it is given, and a correction of its check keeps it', async () => {
  const { id } = await check('-40', '2026-03-31')
  const adjustment = await settleCheckGap(db(), OWNER, id, {
    actorId: ids.unknown,
    categoryId: ids.misc,
    note: 'cash',
    ghost: true,
  })
  assert.deepEqual([adjustment.categoryId, adjustment.note, adjustment.ghost], [ids.misc, 'cash', true])
  const { adjustment: realigned } = await correct(id, { declaredBalance: '-45' })
  assert.deepEqual(realigned, { ...adjustment, amount: '45.00' })

  const other = await check('100', '2026-03-31')
  assert.equal((await settle(other.id)).note, 'Balance adjustment')
})

test('a correction keeps what it does not name, and a null note clears it', async () => {
  const recorded = await recordBalanceCheck(db(), OWNER, {
    accountId: ids.checking,
    declaredBalance: '12.5',
    checkedOn: day('2026-03-31'),
    note: 'on the phone',
  })
  assert.deepEqual(recorded, {
    id: recorded.id,
    accountId: ids.checking,
    checkedOn: '2026-03-31',
    declaredBalance: '12.50',
    computedBalance: '0.00',
    gap: '12.50',
    openGap: '12.50',
    note: 'on the phone',
    adjustmentId: null,
  })
  assert.deepEqual(await correct(recorded.id, {}), { check: recorded, adjustment: null })
  assert.equal((await correct(recorded.id, { note: null })).check.note, null)
})

test('the plan of a correction says what becomes of the adjustment, and writes nothing', async () => {
  await salary()
  const recorded = await check('950', '2026-03-31')
  const plan = (input: CheckEdit) => planCheckCorrection(db(), OWNER, recorded.id, input)
  assert.deepEqual(await plan({ declaredBalance: '900' }), { adjustmentId: null, becomes: 'none' })

  const { id: adjustmentId } = await settle(recorded.id)
  assert.deepEqual(await plan({ declaredBalance: '900' }), { adjustmentId, becomes: 'realigned' })
  assert.deepEqual(await plan({ declaredBalance: '1050' }), { adjustmentId, becomes: 'realigned' })
  assert.deepEqual(await plan({ declaredBalance: '1000' }), { adjustmentId, becomes: 'removed' })
  // On the eve of the salary the books hold nothing.
  const eve = { declaredBalance: '0', checkedOn: day('2026-02-28') }
  assert.deepEqual(await plan(eve), { adjustmentId, becomes: 'removed' })
  await assert.rejects(plan({ note: 'x'.repeat(501) }), refusal('note_too_long'))

  assert.deepEqual(await checkOf(db(), OWNER, recorded.id), { ...recorded, openGap: '0.00', adjustmentId })
  assert.equal((await reread(adjustmentId)).amount, '50.00')
})

test('of two settlements at once, one is refused and records nothing', async () => {
  const { id } = await check('-40', '2026-03-31')
  const settling = () => inTransaction((tx) => settleCheckGap(tx, OWNER, id, { actorId: ids.unknown }))
  const results = await Promise.allSettled([settling(), settling()])
  const refused = results.filter((r) => r.status === 'rejected')
  assert.equal(refused.length, 1)
  assert.ok(refusal('check_already_settled')(refused[0]?.reason))
  assert.equal(await movements(), 1)
})

test('a correction made while the gap is being settled realigns the adjustment', async () => {
  const { id } = await check('-40', '2026-03-31')
  let correcting: ReturnType<typeof correct> | undefined
  const adjustment = await inTransaction(async (tx) => {
    const settled = await settleCheckGap(tx, OWNER, id, { actorId: ids.unknown })
    correcting = inTransaction((other) => correctBalanceCheck(other, OWNER, id, { declaredBalance: '-70' }))
    await wait(100)
    return settled
  })
  assert.deepEqual((await correcting)?.adjustment, { ...adjustment, amount: '70.00' })
})

test('the latest check of each account says when it is too old to be relied on', async () => {
  await check('5', '2026-03-31')
  await check('1', '2026-03-10')
  // Recorded again on the same day, the last one recorded is the one that holds.
  const again = await check('7', '2026-03-31')
  assert.deepEqual(await latest(ids.checking, '2026-03-31'), { ...again, stale: false })
  assert.equal(await latest(ids.savings), undefined)
  const older = await check('2', '2026-02-01', ids.savings)
  assert.deepEqual(await latest(ids.savings), { ...older, stale: true })

  // March 31st and 45 days is May 15th.
  assert.equal((await latest(ids.checking, '2026-05-15'))?.stale, false)
  assert.equal((await latest(ids.checking, '2026-05-16'))?.stale, true)
})

test('checks are read page by page, each once, most recent first', async () => {
  // One statement records them all at the same instant: only the id tells two of a day apart.
  await db()`
    insert into ledger.balance_check (user_id, account_id, checked_on, declared_balance, computed_balance)
    select ${OWNER}, ${ids.checking}, date '2026-01-01' + n / 3, 0, 0 from generate_series(0, 6) n
  `
  const other = await check('0', '2026-01-02', ids.savings)
  const whole = await listChecks(db(), OWNER, { limit: 8 })
  assert.equal(whole.next, null)
  // January 2nd holds three of the first statement and this one, recorded later.
  assert.deepEqual(
    whole.checks.map(({ checkedOn }) => checkedOn.slice(-2)),
    ['03', '02', '02', '02', '02', '01', '01', '01'],
  )
  assert.equal(whole.checks[1]?.id, other.id)

  const read: string[] = []
  let after: string | null = null
  do {
    const page = await listChecks(db(), OWNER, { limit: 3, ...(after !== null && { after }) })
    read.push(...page.checks.map(({ id }) => id))
    after = page.next
  } while (after !== null)
  assert.deepEqual(
    read,
    whole.checks.map(({ id }) => id),
  )

  const ofChecking = await listChecks(db(), OWNER, { accountId: ids.checking, limit: 7 })
  assert.deepEqual([ofChecking.checks.length, ofChecking.next], [7, null])
})

test('a page starts where the last one stopped, even when that check is gone', async () => {
  for (const on of ['2026-01-01', '2026-01-02', '2026-01-03']) await check('0', on)
  const first = await listChecks(db(), OWNER, { limit: 2 })
  await deleteBalanceCheck(db(), OWNER, first.checks[1]?.id ?? '')
  const second = await listChecks(db(), OWNER, { limit: 2, after: first.next ?? assert.fail('no next page') })
  assert.deepEqual(
    second.checks.map(({ checkedOn }) => checkedOn),
    ['2026-01-01'],
  )
})

test('invalid_input: a page only starts from what a page gave', async () => {
  await check('0', '2026-01-01')
  await check('0', '2026-01-02')
  const { next } = await listChecks(db(), OWNER, { limit: 1 })
  assert.ok(next)
  for (const after of ['', 'later', next.slice(0, -1), `${next}0`, next.replace('2026-01-02', '2026-02-31')])
    await assert.rejects(listChecks(db(), OWNER, { limit: 1, after }), refusal('invalid_input'), after)
})

test('check_not_found: the check of someone else is refused as a missing one, and left as it is', async () => {
  const recorded = await check('-40', '2026-03-31')
  const missing = refusal('check_not_found')
  await assert.rejects(checkOf(db(), STRANGER, recorded.id), missing)
  await assert.rejects(planCheckCorrection(db(), STRANGER, recorded.id, {}), missing)
  await assert.rejects(correctBalanceCheck(db(), STRANGER, recorded.id, {}), missing)
  await assert.rejects(settleCheckGap(db(), STRANGER, recorded.id, { actorId: ids.unknown }), missing)
  await assert.rejects(deleteBalanceCheck(db(), STRANGER, recorded.id), missing)
  await assert.rejects(
    recordBalanceCheck(db(), STRANGER, {
      accountId: ids.checking,
      declaredBalance: '0',
      checkedOn: day('2026-03-31'),
    }),
    refusal('account_not_found'),
  )
  assert.equal((await latestChecks(db(), STRANGER, day('2026-04-01'))).size, 0)
  const theirs = await listChecks(db(), STRANGER, { accountId: ids.checking, limit: 5 })
  assert.deepEqual(theirs, { checks: [], next: null })
  assert.deepEqual(await checkOf(db(), OWNER, recorded.id), recorded)
})

test('a refused adjustment leaves the check as it was', async () => {
  const { id } = await check('-40', '2026-03-31')
  await assert.rejects(settle(id, ids.misc), refusal('actor_not_found'))
  const adjustment = await settle(id)
  // Made a transfer since, it has no actor left to realign it on.
  await correctMovement(db(), OWNER, adjustment.id, { targetActorId: null, targetAccountId: ids.savings })
  const settled = await checkOf(db(), OWNER, id)
  await assert.rejects(
    inTransaction((tx) => correctBalanceCheck(tx, OWNER, id, { declaredBalance: '-45' })),
    refusal('bad_target'),
  )
  assert.deepEqual(await checkOf(db(), OWNER, id), settled)
})
