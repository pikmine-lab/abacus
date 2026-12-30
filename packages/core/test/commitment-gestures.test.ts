import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { activityStatement } from '../src/services/activityStatement.ts'
import { createActivity, setActivityAccounts } from '../src/services/catalog.ts'
import {
  cancelCommitment,
  changeAmount,
  commitmentEvents,
  confirmNextOccurrence,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  editCommitment,
  financingSchedule,
  moveAccount,
  pendingOccurrences,
  reviseSchedule,
  setJudgment,
  skipNextOccurrence,
} from '../src/services/commitments.ts'
import { declareAsset, listOperations } from '../src/services/investments.ts'
import { seedUser, setupDb, shareOf, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement, listMovements } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const refused = (code: string) => (e: unknown) => (e as DomainError).code === code

/** Everything a gesture on a commitment may write, to show that a refused one wrote nothing. */
async function written() {
  const sql = db()
  return {
    commitments: [...(await sql`select * from commitment order by id`)],
    events: [...(await sql`select * from commitment_event order by id`)],
    installments: [...(await sql`select * from financing_installment order by id`)],
    movements: [...(await sql`select * from movement order by id`)],
    shares: [...(await sql`select * from advance_share order by id`)],
    operations: [...(await sql`select * from investment_operation order by id`)],
  }
}

async function refusesAndWritesNothing(gesture: () => Promise<unknown>, code: string, what: string = code) {
  const stored = await written()
  await assert.rejects(gesture(), refused(code), what)
  assert.deepEqual(await written(), stored, `${what}: something was written`)
}

/** A user with a paying account and someone who bills them. */
async function payer(id?: string) {
  const user = await seedUser(id)
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const actor = await createActor(user, { name: 'Provider' })
  return { user, account, actor, base: { actorId: actor.id, accountId: account.id } }
}

type Payer = Awaited<ReturnType<typeof payer>>

const subscriptionOf = (f: Payer, more: Partial<Parameters<typeof createSubscription>[1]> = {}) =>
  createSubscription(f.user, {
    ...f.base,
    label: 'Cloud storage',
    amount: 10,
    periodUnit: 'month',
    firstDueOn: '2026-05-01',
    ...more,
  })

const financingOf = (f: Payer, more: Partial<Parameters<typeof createFinancing>[1]> = {}) =>
  createFinancing(f.user, {
    ...f.base,
    label: 'Sofa',
    totalAmount: 300,
    installmentsTotal: 3,
    firstDueOn: '2026-05-10',
    ...more,
  })

async function planOf(f: Payer) {
  const securities = await createAccount({ userId: f.user, name: 'Securities', behavior: 'investment' })
  const asset = await declareAsset(f.user, { name: 'Fund' })
  const plan = await createInvestmentPlan(f.user, {
    label: 'Monthly fund',
    accountId: f.account.id,
    targetAccountId: securities.id,
    assetId: asset.id,
    amount: 100,
    periodUnit: 'month',
    firstDueOn: '2026-05-05',
  })
  return { plan, securities, asset }
}

test('every gesture on a commitment answers commitment_not_found for someone else’s', async () => {
  const owner = await payer('owner')
  const stranger = await payer('stranger')
  const subscription = await subscriptionOf(owner)
  const financing = await financingOf(owner)
  const [line] = await financingSchedule(owner.user, financing.id)
  const { user } = stranger

  const gestures: [string, () => Promise<unknown>][] = [
    ['confirm', () => confirmNextOccurrence(user, subscription.id)],
    ['skip', () => skipNextOccurrence(user, subscription.id)],
    ['events', () => commitmentEvents(user, subscription.id)],
    ['change the price', () => changeAmount(user, subscription.id, 12)],
    ['move the account', () => moveAccount(user, subscription.id, stranger.account.id)],
    ['edit', () => editCommitment(user, subscription.id, { label: 'Mine now' })],
    ['judge', () => setJudgment(user, subscription.id, 'to_cancel')],
    ['cancel', () => cancelCommitment(user, subscription.id)],
    ['read the schedule', () => financingSchedule(user, financing.id)],
    [
      'revise the schedule',
      () => reviseSchedule(user, financing.id, [{ id: line!.id, dueOn: '2026-05-10', amount: 1 }]),
    ],
  ]
  for (const [what, gesture] of gestures) await refusesAndWritesNothing(gesture, 'commitment_not_found', what)
})

test('a commitment is cancelled once, and then neither skips nor cancels again', async () => {
  const f = await payer()
  const subscription = await subscriptionOf(f)
  await cancelCommitment(f.user, subscription.id, '2026-05-15')

  await refusesAndWritesNothing(() => cancelCommitment(f.user, subscription.id), 'already_cancelled')
  await refusesAndWritesNothing(() => skipNextOccurrence(f.user, subscription.id), 'cancelled')
})

test('a financing is declared with a total or a schedule, of the length it says', async () => {
  const f = await payer()
  await refusesAndWritesNothing(() => financingOf(f, { totalAmount: undefined }), 'financing_needs_amount')
  await refusesAndWritesNothing(
    () => financingOf(f, { installments: [{ dueOn: '2026-05-10', amount: 300 }] }),
    'schedule_length_mismatch',
  )
})

test('a revision keeps lines of its own plan, each of them once', async () => {
  const f = await payer()
  const financing = await financingOf(f)
  const other = await financingOf(f, { label: 'Table' })
  const [first] = await financingSchedule(f.user, financing.id)
  const [foreign] = await financingSchedule(f.user, other.id)
  const line = (id: string) => ({ id, dueOn: '2026-05-10', amount: 100 })

  await refusesAndWritesNothing(
    () => reviseSchedule(f.user, financing.id, [line(foreign!.id)]),
    'installment_not_found',
  )
  await refusesAndWritesNothing(
    () => reviseSchedule(f.user, financing.id, [line(first!.id), line(first!.id)]),
    'installment_repeated',
  )
})

test('a gesture of one kind is refused on the others', async () => {
  const f = await payer()
  const subscription = await subscriptionOf(f)
  const financing = await financingOf(f)
  const { plan, securities, asset } = await planOf(f)

  for (const commitment of [financing, plan])
    await refusesAndWritesNothing(
      () => setJudgment(f.user, commitment.id, 'to_cancel'),
      'not_a_subscription',
      `judge a ${commitment.kind}`,
    )
  for (const commitment of [subscription, financing]) {
    for (const edit of [{ targetAccountId: securities.id }, { assetId: asset.id }])
      await refusesAndWritesNothing(
        () => editCommitment(f.user, commitment.id, edit),
        'not_a_placement',
        `${Object.keys(edit)} on a ${commitment.kind}`,
      )
  }
  for (const commitment of [subscription, plan])
    await refusesAndWritesNothing(
      () => reviseSchedule(f.user, commitment.id, [{ dueOn: '2026-05-10', amount: 10 }]),
      'not_a_financing',
      `revise a ${commitment.kind}`,
    )
})

test('a paid line that was refunded stays on the schedule, and nothing else is revised', async () => {
  const f = await payer()
  const flatmate = await createActor(f.user, { name: 'Flatmate' })
  const financing = await financingOf(f, {
    refundShares: [{ debtorActorId: flatmate.id, amount: 40, perOccurrence: true }],
  })
  const { movement } = await confirmNextOccurrence(f.user, financing.id)
  await declareMovement(f.user, {
    happenedOn: '2026-05-12',
    amount: 40,
    sourceActorId: flatmate.id,
    targetAccountId: f.account.id,
    refundsShareId: await shareOf(movement.id),
  })
  const [, second, third] = await financingSchedule(f.user, financing.id)

  // The paid line is left out, and a kept one changes: neither goes through.
  await refusesAndWritesNothing(
    () =>
      reviseSchedule(f.user, financing.id, [
        { id: second!.id, dueOn: '2026-06-20', amount: 150 },
        { id: third!.id, dueOn: '2026-07-10', amount: 100 },
      ]),
    'refunded_movement',
  )
})

test('a plan corrected to feed another account and buy another asset does so from its next occurrence', async () => {
  const f = await payer()
  const { plan, securities, asset } = await planOf(f)
  const first = await confirmNextOccurrence(f.user, plan.id, { quantity: 1 })
  const otherSecurities = await createAccount({ userId: f.user, name: 'Savings', behavior: 'investment' })
  const otherAsset = await declareAsset(f.user, { name: 'Bond fund' })

  await editCommitment(f.user, plan.id, { targetAccountId: otherSecurities.id, assetId: otherAsset.id })
  const [due] = await pendingOccurrences(f.user, '2026-06-05')
  assert.deepEqual(due!.placement, { targetAccountId: otherSecurities.id, assetId: otherAsset.id })
  const second = await confirmNextOccurrence(f.user, plan.id, { quantity: 2 })

  const movements = new Map((await listMovements(f.user)).map((m) => [m.id, m.targetAccountId]))
  assert.equal(movements.get(first.movement.id), securities.id)
  assert.equal(movements.get(second.movement.id), otherSecurities.id)
  const operations = new Map(
    (await listOperations(f.user)).map((o) => [o.movementId, [o.accountId, o.assetId]]),
  )
  assert.deepEqual(operations.get(first.movement.id), [securities.id, asset.id])
  assert.deepEqual(operations.get(second.movement.id), [otherSecurities.id, otherAsset.id])
})

test('a subscription given another activity and lock-in date carries them from its next occurrence', async () => {
  const f = await payer()
  const before = await createActivity(f.user, { name: 'Workshop' })
  const later = await createActivity(f.user, { name: 'Studio' })
  for (const activity of [before, later]) {
    await db()`update activity set kind = 'business' where id = ${activity.id}`
    await setActivityAccounts(f.user, activity.id, [f.account.id])
  }
  const subscription = await subscriptionOf(f, { activityId: before.id, engagedUntil: '2026-12-31' })
  const first = await confirmNextOccurrence(f.user, subscription.id)

  await editCommitment(f.user, subscription.id, { activityId: later.id, engagedUntil: '2027-06-30' })
  const [due] = await pendingOccurrences(f.user, '2026-06-01')
  assert.equal(due!.commitment.activityId, later.id)
  assert.equal(due!.commitment.engagedUntil, '2027-06-30')
  const second = await confirmNextOccurrence(f.user, subscription.id)

  const movements = new Map((await listMovements(f.user)).map((m) => [m.id, m.activityId]))
  assert.equal(movements.get(first.movement.id), before.id)
  assert.equal(movements.get(second.movement.id), later.id)
})

test('a recurring income is judged like an expense', async () => {
  const f = await payer()
  const salary = await subscriptionOf(f, { label: 'Retainer', direction: 'incoming', amount: 900 })

  const judged = await setJudgment(f.user, salary.id, 'reducible', 'Renegotiate in spring')

  assert.deepEqual([judged.judgment, judged.judgmentNote], ['reducible', 'Renegotiate in spring'])
  const events = await commitmentEvents(f.user, salary.id)
  assert.equal(events.filter((e) => e.type === 'judgment_changed').length, 1)
})

test('an activity keeps aside what its commitments still take out before the month ends', async () => {
  const f = await payer()
  const activity = await createActivity(f.user, { name: 'Freelance' })
  await db()`update activity set kind = 'business' where id = ${activity.id}`
  await setActivityAccounts(f.user, activity.id, [f.account.id])
  const own = { activityId: activity.id }
  // Past its date on the day of the statement, and still not confirmed: it counts. Its September one does not.
  await subscriptionOf(f, { ...own, label: 'Software', amount: 30.1, firstDueOn: '2026-08-05' })
  // The August installment counts, the September one does not.
  await financingOf(f, {
    ...own,
    label: 'Laptop',
    totalAmount: 400.4,
    installmentsTotal: 2,
    firstDueOn: '2026-08-25',
  })
  // What comes in is not a charge.
  await subscriptionOf(f, {
    ...own,
    label: 'Retainer',
    direction: 'incoming',
    amount: 1000,
    firstDueOn: '2026-08-10',
  })

  const statement = await activityStatement(f.user, activity.id, 2026, '2026-08-15')

  assert.equal(statement.payableToSelf.commitments, 230.3)
})
