import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, mock, test } from 'node:test'
import { setTimeZone } from '@abacus/identity'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { closeAccount, createAccount, listAccounts } from '../src/services/accounts.ts'
import { activityAlerts } from '../src/services/activityAlerts.ts'
import { activityStatement, confirmNilReturn } from '../src/services/activityStatement.ts'
import { createActor } from '../src/services/actors.ts'
import { describeShares, openClaims, setShareSchedule } from '../src/services/advances.ts'
import { recordBalanceCheck } from '../src/services/balanceChecks.ts'
import { confirmStatement, createCard } from '../src/services/cards.ts'
import { closeActivity, createActivity, setActivityAccounts } from '../src/services/catalog.ts'
import {
  cancelCommitment,
  changeAmount,
  commitmentEvents,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  editCommitment,
  listCommitments,
  listCommitmentsWithProgress,
  moveAccount,
  pendingOccurrences,
  setJudgment,
} from '../src/services/commitments.ts'
import { currentDayOf } from '../src/services/day.ts'
import { declareAsset, portfolio, recordOperations, valuationHistory } from '../src/services/investments.ts'
import {
  cancelInvoice,
  declareInvoice,
  listInvoices,
  outstandingInvoices,
  remindInvoice,
  settleInvoice,
} from '../src/services/invoices.ts'
import { declareMovement, listMovements, refundShare } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

/**
 * At this instant it is already November 1st in Auckland and still October
 * 31st in New York, the time zone of the instance here: a service that read
 * the day of the instance would answer the wrong month.
 */
const NOW = Date.parse('2026-10-31T23:30:00Z')
const LAST_OF_OCTOBER = '2026-10-31'
const FIRST_OF_NOVEMBER = '2026-11-01'

const { DEFAULT_TIME_ZONE } = process.env

before(setupDb)
beforeEach(async () => {
  await truncateAll()
  process.env.DEFAULT_TIME_ZONE = 'America/New_York'
  mock.timers.enable({ apis: ['Date'], now: NOW })
})
afterEach(() => {
  mock.timers.reset()
  if (DEFAULT_TIME_ZONE === undefined) delete process.env.DEFAULT_TIME_ZONE
  else process.env.DEFAULT_TIME_ZONE = DEFAULT_TIME_ZONE
})
after(teardownDb)

const rejects = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (e: DomainError) => e.code === code)

const livesIn = (user: string, timeZone: string) => setTimeZone(db(), user, timeZone)

/** Someone in Auckland, with a current account opened on 1000 euros and someone to pay. */
async function aucklander() {
  const user = await seedUser()
  await livesIn(user, 'Pacific/Auckland')
  const checking = await createAccount({
    userId: user,
    name: 'Checking',
    behavior: 'payment',
    openingBalance: 1000,
    openedOn: '2026-01-01',
  })
  const shop = await createActor(user, { name: 'Shop' })
  return { user, checking, shop }
}

async function businessActivity(user: string, accountId: string): Promise<string> {
  const { id } = await createActivity(user, { name: 'Freelance' })
  await db()`
    update activity set kind = 'business', started_on = '2026-01-01', revenue_basis = 'cash',
                        deductible_expenses = 'none'
    where id = ${id}
  `
  await setActivityAccounts(user, id, [accountId])
  return id
}

/** A monthly rule on the receipts, its source to be read again on the first of November. */
async function monthlyLevy(user: string, activityId: string): Promise<string> {
  const sql = db()
  const [levy] = await sql<{ id: string }[]>`
    insert into levy (user_id, activity_id, name, kind, valid_from, base_measure, amount_form, rate,
                      period, due, status, review_on)
    values (${user}, ${activityId}, 'Contributions', 'social', '2026-01-01', 'revenue', 'rate', 20,
            'month', ${sql.json({ type: 'end_of_next_month' })}, 'confirmed', ${FIRST_OF_NOVEMBER})
    returning id
  `
  return levy!.id
}

test('the current day is the one of the person, and of the instance until they choose', async () => {
  const user = await seedUser()
  assert.equal(await currentDayOf(user), LAST_OF_OCTOBER)

  await livesIn(user, 'Pacific/Auckland')
  assert.equal(await currentDayOf(user), FIRST_OF_NOVEMBER)

  await livesIn(user, 'America/New_York')
  assert.equal(await currentDayOf(user), LAST_OF_OCTOBER)
})

test('the day is read in the transaction it is given', async () => {
  const user = await seedUser()
  await db().begin(async (tx) => {
    await setTimeZone(tx, user, 'Pacific/Auckland')
    assert.equal(await currentDayOf(user, tx), FIRST_OF_NOVEMBER)
    // Nothing is committed yet: any other connection still reads the instance's day.
    assert.equal(await currentDayOf(user), LAST_OF_OCTOBER)
  })
})

test('an expense of the day counts in the balance of the day', async () => {
  const { user, checking, shop } = await aucklander()
  const balance = async () => (await listAccounts(user)).find((a) => a.id === checking.id)!.balance

  await declareMovement(user, {
    happenedOn: await currentDayOf(user),
    amount: 40,
    sourceAccountId: checking.id,
    targetActorId: shop.id,
  })
  const [expense] = await listMovements(user)
  assert.equal(expense!.happenedOn, FIRST_OF_NOVEMBER)
  assert.equal(await balance(), '960.00')

  // Back where it is still October, that expense has not happened yet.
  await livesIn(user, 'America/New_York')
  assert.equal(await balance(), '1000.00')
})

test('changing time zone moves no declared date', async () => {
  const { user, checking, shop } = await aucklander()
  const activityId = await businessActivity(user, checking.id)
  await declareMovement(user, {
    happenedOn: FIRST_OF_NOVEMBER,
    amount: 40,
    sourceAccountId: checking.id,
    targetActorId: shop.id,
  })
  await recordBalanceCheck(user, checking.id, 960)
  await createSubscription(user, {
    label: 'Music',
    actorId: shop.id,
    accountId: checking.id,
    amount: 10,
    periodUnit: 'month',
    firstDueOn: '2026-11-05',
  })
  const invoice = await declareInvoice(user, {
    activityId,
    actorId: shop.id,
    issuedOn: '2026-10-01',
    dueOn: LAST_OF_OCTOBER,
    baseAmount: 100,
  })
  await remindInvoice(user, invoice.id)
  const declared = async () => ({
    accounts: await db()`select * from account where user_id = ${user}`,
    movements: await db()`select * from movement where user_id = ${user}`,
    checks: await db()`select * from balance_check where user_id = ${user}`,
    commitments: await db()`select * from commitment where user_id = ${user}`,
    events: await db()`
      select e.* from commitment_event e join commitment c on c.id = e.commitment_id where c.user_id = ${user}
    `,
    invoices: await db()`select * from invoice where user_id = ${user}`,
  })
  const before = await declared()
  for (const [name, rows] of Object.entries(before)) assert.equal(rows.length, 1, name)

  for (const timeZone of ['America/New_York', 'Pacific/Kiritimati', 'UTC']) {
    await livesIn(user, timeZone)
    assert.deepEqual(await declared(), before)
  }
})

test('what is recorded without a day is dated on the day of the person', async () => {
  const { user, checking } = await aucklander()
  const { check } = await recordBalanceCheck(user, checking.id, 1000)
  assert.equal(check.checkedOn, FIRST_OF_NOVEMBER)

  const activity = await createActivity(user, { name: 'Choir' })
  assert.equal((await closeActivity(user, activity.id)).closedOn, FIRST_OF_NOVEMBER)
  assert.equal((await closeAccount(user, checking.id)).closedOn, FIRST_OF_NOVEMBER)
})

test('a card statement can be debited on the day of the person, and not after', async () => {
  const { user, checking, shop } = await aucklander()
  const card = await createCard(user, {
    name: 'Gold',
    accountId: checking.id,
    expiryMonth: '2029-09',
    debitMode: 'deferred',
    statementDay: 25,
    statementShift: 'none',
    debitDay: 31,
    debitShift: 'none',
  })
  const purchase = await declareMovement(user, {
    happenedOn: '2026-10-20',
    amount: 40,
    sourceAccountId: checking.id,
    targetActorId: shop.id,
    cardId: card.id,
  })
  const statementId = purchase.cardStatementId!

  await rejects(confirmStatement(user, statementId, '2026-11-02'), 'statement_debit_ahead')
  assert.equal((await confirmStatement(user, statementId, FIRST_OF_NOVEMBER)).debitedOn, FIRST_OF_NOVEMBER)

  await livesIn(user, 'America/New_York')
  await rejects(confirmStatement(user, statementId, FIRST_OF_NOVEMBER), 'statement_debit_ahead')
})

test('every gesture on a commitment is dated on the day of the person', async () => {
  const { user, checking, shop } = await aucklander()
  const pea = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  const asset = await declareAsset(user, { name: 'House' })
  const terms = { actorId: shop.id, accountId: checking.id, firstDueOn: '2026-11-05' }
  const music = await createSubscription(user, { ...terms, label: 'Music', amount: 10, periodUnit: 'month' })
  const laptop = await createFinancing(user, {
    ...terms,
    label: 'Laptop',
    totalAmount: 300,
    installmentsTotal: 3,
  })
  const plan = await createInvestmentPlan(user, {
    label: 'Monthly placement',
    accountId: checking.id,
    targetAccountId: pea.id,
    assetId: asset.id,
    amount: 50,
    periodUnit: 'month',
    firstDueOn: '2026-11-05',
  })
  await changeAmount(user, music.id, 12)
  await setJudgment(user, music.id, 'essential')
  assert.equal((await cancelCommitment(user, music.id)).cancelledOn, FIRST_OF_NOVEMBER)

  const dated = async (id: string) => (await commitmentEvents(user, id)).map((e) => [e.type, e.occurredOn])
  assert.deepEqual(await dated(music.id), [
    ['created', FIRST_OF_NOVEMBER],
    ['price_changed', FIRST_OF_NOVEMBER],
    ['judgment_changed', FIRST_OF_NOVEMBER],
    ['cancelled', FIRST_OF_NOVEMBER],
  ])
  assert.deepEqual(await dated(laptop.id), [['created', FIRST_OF_NOVEMBER]])
  assert.deepEqual(await dated(plan.id), [['created', FIRST_OF_NOVEMBER]])
})

test('a commitment hits the account in force on the day of the person', async () => {
  const { user, checking, shop } = await aucklander()
  const joint = await createAccount({ userId: user, name: 'Joint', behavior: 'payment' })
  const { id } = await createSubscription(user, {
    label: 'Music',
    actorId: shop.id,
    accountId: checking.id,
    amount: 10,
    periodUnit: 'month',
    firstDueOn: '2026-11-05',
  })
  assert.equal((await moveAccount(user, id, joint.id)).accountId, joint.id)
  assert.equal((await editCommitment(user, id, { label: 'Streaming' })).accountId, joint.id)
  assert.equal((await listCommitments(user))[0]!.accountId, joint.id)
  assert.equal((await listCommitmentsWithProgress(user))[0]!.accountId, joint.id)

  // Read from New York, the move is announced for tomorrow.
  await livesIn(user, 'America/New_York')
  const [ahead] = await listCommitments(user)
  assert.equal(ahead!.accountId, checking.id)
  assert.deepEqual(ahead!.nextAccountMove, { accountId: joint.id, effectiveOn: FIRST_OF_NOVEMBER })
})

test('an occurrence is due on the day of the person', async () => {
  const { user, checking, shop } = await aucklander()
  await createSubscription(user, {
    label: 'Music',
    actorId: shop.id,
    accountId: checking.id,
    amount: 10,
    periodUnit: 'month',
    firstDueOn: FIRST_OF_NOVEMBER,
  })
  const first = async () => {
    const [occurrence] = await pendingOccurrences(user)
    return [occurrence!.dueOn, occurrence!.ahead]
  }
  assert.deepEqual(await first(), [FIRST_OF_NOVEMBER, false])

  await livesIn(user, 'America/New_York')
  assert.deepEqual(await first(), [FIRST_OF_NOVEMBER, true])
})

test('a claim is late, and lands on the account in force, on the day of the person', async () => {
  const { user, checking, shop } = await aucklander()
  const joint = await createAccount({ userId: user, name: 'Joint', behavior: 'payment' })
  const friend = await createActor(user, { name: 'Friend' })
  const { id } = await createFinancing(user, {
    label: 'Laptop',
    actorId: shop.id,
    accountId: checking.id,
    totalAmount: 300,
    installmentsTotal: 3,
    firstDueOn: '2026-11-05',
    refundShares: [{ debtorActorId: friend.id, amount: 300, perOccurrence: false }],
  })
  const shareId = (await openClaims(user))[0]!.share.id
  await setShareSchedule(user, shareId, { count: 3, firstDueOn: FIRST_OF_NOVEMBER })
  await moveAccount(user, id, joint.id)

  const [claim] = await openClaims(user)
  assert.equal(claim!.lateAmount, 100)
  assert.equal(claim!.accountId, joint.id)
  assert.equal((await describeShares(user, [shareId])).get(shareId)!.commitment!.accountId, joint.id)

  const refund = await refundShare(user, shareId, { amount: 100 })
  assert.equal(refund.happenedOn, FIRST_OF_NOVEMBER)
  assert.equal(refund.targetAccountId, joint.id)

  await livesIn(user, 'America/New_York')
  const early = await refundShare(user, shareId, { amount: 100 })
  assert.equal(early.happenedOn, LAST_OF_OCTOBER)
  assert.equal(early.targetAccountId, checking.id)
})

test('an invoice is overdue, reminded, paid and cancelled on the day of the person', async () => {
  const { user, checking, shop } = await aucklander()
  const activityId = await businessActivity(user, checking.id)
  const bill = () =>
    declareInvoice(user, {
      activityId,
      actorId: shop.id,
      issuedOn: '2026-10-01',
      dueOn: LAST_OF_OCTOBER,
      baseAmount: 100,
    })
  const paid = await bill()
  const dropped = await bill()
  assert.equal(paid.state, 'overdue')
  const states = async () => (await listInvoices(user)).map((invoice) => invoice.state)
  assert.deepEqual(await states(), ['overdue', 'overdue'])
  assert.equal((await outstandingInvoices(user))[0]!.state, 'overdue')

  const reminded = await remindInvoice(user, paid.id)
  assert.deepEqual([reminded.remindedOn, reminded.state], [FIRST_OF_NOVEMBER, 'overdue'])
  assert.equal((await cancelInvoice(user, dropped.id)).cancelledOn, FIRST_OF_NOVEMBER)
  const { movement } = await settleInvoice(user, paid.id, { accountId: checking.id, amount: 60 })
  assert.equal(movement.happenedOn, FIRST_OF_NOVEMBER)

  await livesIn(user, 'America/New_York')
  assert.deepEqual((await states()).sort(), ['cancelled', 'pending'])
})

test('a portfolio is read up to the day of the person', async () => {
  const user = await seedUser()
  await livesIn(user, 'Pacific/Auckland')
  const pea = await createAccount({
    userId: user,
    name: 'PEA',
    behavior: 'investment',
    openingBalance: 500,
    openedOn: '2026-10-01',
  })
  const bank = await createActor(user, { name: 'Bank' })
  const asset = await declareAsset(user, { name: 'House' })
  await recordOperations(user, [
    { accountId: pea.id, assetId: asset.id, type: 'buy', quantity: 1, amount: 100, operatedOn: '2026-10-05' },
  ])
  await declareMovement(user, {
    happenedOn: FIRST_OF_NOVEMBER,
    amount: 50,
    sourceActorId: bank.id,
    targetAccountId: pea.id,
  })
  const cash = async () => Number((await portfolio(user))[0]!.cash)
  const here = await cash()
  assert.equal((await valuationHistory(user))!.to, FIRST_OF_NOVEMBER)

  await livesIn(user, 'America/New_York')
  assert.equal(here - (await cash()), 50)
  assert.equal((await valuationHistory(user))!.to, LAST_OF_OCTOBER)
})

test('an activity is read, and its return filed, on the day of the person', async () => {
  const { user, checking } = await aucklander()
  const activityId = await businessActivity(user, checking.id)
  const levyId = await monthlyLevy(user, activityId)
  const october = { levyId, periodStart: '2026-10-01' }
  const reviewDue = async () => (await activityStatement(user, activityId, 2026)).levies[0]!.reviewDue
  const alerts = async () => (await activityAlerts(user)).map((alert) => alert.kind)

  // In New York, October is still running and the rule is not to be read again yet.
  await livesIn(user, 'America/New_York')
  assert.equal(await reviewDue(), false)
  assert.deepEqual(await alerts(), [])
  await rejects(confirmNilReturn(user, october), 'levy_period_running')

  await livesIn(user, 'Pacific/Auckland')
  assert.equal(await reviewDue(), true)
  assert.deepEqual(await alerts(), ['rule_review_due'])
  await confirmNilReturn(user, october)
})
