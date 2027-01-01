import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { declareAsset } from '@abacus/core/services/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  cancelCommitment,
  changeCommitmentAccount,
  changeCommitmentPrice,
  commitments,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  editCommitment,
  judgeSubscription,
  Refusal,
  type RefusalCode,
  setTimeZone,
} from '../index.ts'

/*
 * The gestures that change one thing of a commitment: what the person makes of
 * it, the account it hits, what it costs, and its end.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let stranger: Context

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
})
afterEach(() => mock.timers.reset())
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const MISSING = '00000000-0000-4000-8000-000000000000'

/** Two accounts and a broker, with a commitment of each kind on the first one. */
async function engaged() {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const joint = await createAccount(person, { name: 'Joint', behavior: 'payment' })
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const shop = await createActor(person, { name: 'Shop' })
  const fund = await declareAsset(person.userId, { name: 'Fund' })
  const monthly = { accountId: checking.id, periodUnit: 'month', firstDueOn: '2026-05-01' } as const
  const actor = { id: shop.id }
  const subscription = await createSubscription(person, {
    ...monthly,
    label: 'Transit pass',
    actor,
    amount: '80',
    refundShares: [{ debtor: { name: 'Employer', create: true }, amount: '40' }],
  })
  const salary = await createSubscription(person, {
    ...monthly,
    label: 'Salary',
    actor,
    amount: '900',
    direction: 'incoming',
  })
  const financing = await createFinancing(person, {
    ...monthly,
    label: 'Sofa',
    actor,
    totalAmount: '300',
    installmentsTotal: 3,
  })
  const plan = await createInvestmentPlan(person, {
    ...monthly,
    label: 'Savings plan',
    targetAccountId: broker.id,
    asset: { id: fund.id },
    amount: '100',
  })
  return {
    checking,
    joint,
    broker,
    subscription: subscription.commitment,
    salary: salary.commitment,
    financing: financing.commitment,
    plan: plan.commitment,
  }
}

/** What happened to a commitment since it was declared. */
async function historyOf(id: string) {
  const events = await db()<{ type: string; occurredOn: string; [said: string]: string | null }[]>`
    select type, occurred_on, amount, currency, account_id, note from commitments.commitment_event
    where commitment_id = ${id} and type <> 'created' order by occurred_on, created_at
  `
  return events.map(({ type, occurredOn, amount, currency, accountId, note }) => ({
    type,
    occurredOn,
    ...(amount && { amount, currency }),
    ...(accountId && { accountId }),
    ...(note && { note }),
  }))
}

test('each of these gestures refuses the commitment of someone else as one that does not exist', async () => {
  const { subscription } = await engaged()
  const theirs = await createAccount(stranger, { name: 'Checking', behavior: 'payment' })
  for (const id of [subscription.id, MISSING])
    for (const gesture of [
      () => judgeSubscription(stranger, { id, judgment: 'to_cancel' }),
      () => changeCommitmentAccount(stranger, { id, accountId: theirs.id }),
      () => changeCommitmentPrice(stranger, { id, amount: '90' }),
      () => cancelCommitment(stranger, { id }),
    ])
      await assert.rejects(gesture(), refusal('commitment_not_found'), String(gesture))
  for (const accountId of [theirs.id, MISSING])
    await assert.rejects(
      changeCommitmentAccount(person, { id: subscription.id, accountId }),
      refusal('account_not_found'),
    )
  assert.deepEqual(await historyOf(subscription.id), [])
})

test('a subscription is judged, its note kept until another one is said', async () => {
  const { subscription, salary } = await engaged()
  const judged = async (input: Omit<Parameters<typeof judgeSubscription>[1], 'id'>) => {
    const { commitment } = await judgeSubscription(person, { id: subscription.id, ...input })
    return [commitment.judgment, commitment.judgmentNote]
  }
  assert.deepEqual(await judged({ judgment: 'reducible', note: ' Zone 1 is enough ' }), [
    'reducible',
    'Zone 1 is enough',
  ])
  assert.deepEqual(await judged({ judgment: 'to_cancel' }), ['to_cancel', 'Zone 1 is enough'])
  assert.deepEqual(await judged({ judgment: 'essential', note: '' }), ['essential', null])
  assert.deepEqual(await historyOf(subscription.id), [
    { type: 'judgment_changed', occurredOn: person.today, note: 'reducible: Zone 1 is enough' },
    { type: 'judgment_changed', occurredOn: person.today, note: 'to_cancel' },
    { type: 'judgment_changed', occurredOn: person.today, note: 'essential' },
  ])

  // A regular income is judged like an expense.
  const { commitment } = await judgeSubscription(person, { id: salary.id, judgment: 'reducible' })
  assert.equal(commitment.judgment, 'reducible')
})

test('only a subscription is judged, with a judgment and a note it can have', async () => {
  const { subscription, financing, plan } = await engaged()
  for (const { id } of [financing, plan])
    await assert.rejects(
      judgeSubscription(person, { id, judgment: 'essential' }),
      refusal('not_a_subscription'),
    )
  await assert.rejects(
    judgeSubscription(person, { id: subscription.id, judgment: 'useless' as 'essential' }),
    refusal('invalid_input'),
  )
  await assert.rejects(
    judgeSubscription(person, { id: subscription.id, judgment: 'essential', note: 'x'.repeat(501) }),
    refusal('note_too_long'),
  )
})

test('a move announced ahead waits for its date, and says so meanwhile', async () => {
  const { salary, checking, joint } = await engaged()
  const effectiveOn = '2099-06-01'
  const announced = { accountId: joint.id, effectiveOn }

  const { commitment } = await changeCommitmentAccount(person, { id: salary.id, ...announced })
  assert.deepEqual([commitment.accountId, commitment.nextAccountMove], [checking.id, announced])
  const listed = (await commitments(person, {})).commitments.find(({ id }) => id === salary.id)
  assert.deepEqual([listed?.accountId, listed?.nextAccountMove], [checking.id, announced])
  assert.deepEqual(await historyOf(salary.id), [
    { type: 'account_changed', occurredOn: effectiveOn, accountId: joint.id },
  ])
})

test('each occurrence lands on the account of its own day, however late it is confirmed', async () => {
  const { salary, checking, joint } = await engaged()
  await changeCommitmentAccount(person, { id: salary.id, accountId: joint.id, effectiveOn: '2026-06-01' })

  const { pending } = await commitments(person, { until: '2026-06-01' })
  const due = pending.filter(({ commitmentId, ahead }) => commitmentId === salary.id && !ahead)
  assert.deepEqual(
    due.slice(0, 2).map(({ dueOn, accountId }) => [dueOn, accountId]),
    [
      ['2026-05-01', checking.id],
      ['2026-06-01', joint.id],
    ],
  )
  for (const account of [checking, joint])
    assert.equal((await confirmOccurrence(person, { id: salary.id })).movement.targetAccountId, account.id)
})

test('a plan never leaves the account it feeds', async () => {
  const { plan, broker } = await engaged()
  await assert.rejects(
    changeCommitmentAccount(person, { id: plan.id, accountId: broker.id }),
    refusal('same_account'),
  )
  assert.deepEqual(await historyOf(plan.id), [])
})

test('a new price keeps the day of the change, and what others pay back', async () => {
  const { subscription, plan } = await engaged()
  const { commitment } = await changeCommitmentPrice(person, {
    id: subscription.id,
    amount: '90.005',
    effectiveOn: '2026-06-01',
  })
  assert.deepEqual(commitment, { ...subscription, amount: { amount: '90.01', currency: 'EUR' } })
  assert.deepEqual(await historyOf(subscription.id), [
    { type: 'price_changed', occurredOn: '2026-06-01', amount: '90.01', currency: 'EUR' },
  ])
  const owed = await recoveries.sharesOn(db(), person.userId, { commitmentIds: [subscription.id] })
  assert.deepEqual(
    owed.map(({ amount }) => amount),
    ['40.00'],
  )

  const raised = await changeCommitmentPrice(person, { id: plan.id, amount: '120', currency: 'eur' })
  assert.deepEqual(raised.commitment.amount, { amount: '120.00', currency: 'EUR' })
})

test('a price stays above what others pay back of it, in the currency they owe it in', async () => {
  const { subscription } = await engaged()
  const priced = (amount: string, currency = 'EUR') =>
    changeCommitmentPrice(person, { id: subscription.id, amount, currency })
  await assert.rejects(priced('39.99'), refusal('refund_share_above_price'))
  await assert.rejects(priced('90', 'USD'), refusal('refund_share_keeps_currency'))
  assert.deepEqual(await historyOf(subscription.id), [])

  assert.equal((await priced('40')).commitment.amount.amount, '40.00')
  await editCommitment(person, { id: subscription.id, refundShares: null })
  assert.deepEqual((await priced('10', 'USD')).commitment.amount, { amount: '10.00', currency: 'USD' })
})

test('a financing is priced by its schedule, and a plan in euros', async () => {
  const { financing, plan } = await engaged()
  await assert.rejects(
    changeCommitmentPrice(person, { id: financing.id, amount: '120' }),
    refusal('financing_price_is_its_schedule'),
  )
  await assert.rejects(
    changeCommitmentPrice(person, { id: financing.id, amount: '120', currency: 'USD' }),
    refusal('financing_keeps_currency'),
  )
  await assert.rejects(
    changeCommitmentPrice(person, { id: plan.id, amount: '120', currency: 'USD' }),
    refusal('plan_stays_eur'),
  )
  for (const { id } of [financing, plan]) assert.deepEqual(await historyOf(id), [])
})

test('a commitment is cancelled once, on the day it is said to end', async () => {
  const { subscription, financing } = await engaged()
  const { commitment } = await cancelCommitment(person, { id: subscription.id, effectiveOn: '2026-05-15' })
  assert.deepEqual(commitment, { ...subscription, cancelledOn: '2026-05-15' })
  assert.deepEqual(await historyOf(subscription.id), [{ type: 'cancelled', occurredOn: '2026-05-15' }])
  await assert.rejects(cancelCommitment(person, { id: subscription.id }), refusal('already_cancelled'))

  for (let paid = 0; paid < 3; paid++) await confirmOccurrence(person, { id: financing.id })
  await assert.rejects(cancelCommitment(person, { id: financing.id }), refusal('financing_settled'))
})

test('what is said without a day is dated on the day of the person', async () => {
  // Already November 1st in Auckland, still October 31st in New York.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  const { subscription, checking, joint } = await engaged()
  await setTimeZone(person, { timeZone: 'Pacific/Auckland' })
  person = await contextFor('first')
  const { id } = subscription

  const moved = await changeCommitmentAccount(person, { id, accountId: joint.id })
  assert.equal(moved.commitment.accountId, joint.id)
  assert.equal((await editCommitment(person, { id, label: 'Bus' })).commitment.accountId, joint.id)
  await changeCommitmentPrice(person, { id, amount: '90' })
  await judgeSubscription(person, { id, judgment: 'essential' })
  assert.equal((await cancelCommitment(person, { id })).commitment.cancelledOn, '2026-11-01')
  assert.deepEqual(
    (await historyOf(id)).map(({ type, occurredOn }) => [type, occurredOn]),
    ['account_changed', 'price_changed', 'judgment_changed', 'cancelled'].map((type) => [type, '2026-11-01']),
  )

  // Seen from New York, the move is announced for tomorrow.
  await setTimeZone(person, { timeZone: 'America/New_York' })
  const { commitment } = await editCommitment(await contextFor('first'), { id, label: 'Bus' })
  assert.deepEqual(
    [commitment.accountId, commitment.nextAccountMove],
    [checking.id, { accountId: joint.id, effectiveOn: '2026-11-01' }],
  )
})
