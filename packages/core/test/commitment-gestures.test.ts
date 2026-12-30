import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { activityStatement } from '../src/services/activityStatement.ts'
import { createActivity, setActivityAccounts } from '../src/services/catalog.ts'
import {
  commitmentEvents,
  createFinancing,
  createSubscription,
  financingSchedule,
} from '../src/services/commitments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor } from './ledger.ts'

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

test('every gesture on a commitment answers commitment_not_found for someone else’s', async () => {
  const owner = await payer('owner')
  const stranger = await payer('stranger')
  const subscription = await subscriptionOf(owner)
  const financing = await financingOf(owner)
  const { user } = stranger

  const gestures: [string, () => Promise<unknown>][] = [
    ['events', () => commitmentEvents(user, subscription.id)],
    ['read the schedule', () => financingSchedule(user, financing.id)],
  ]
  for (const [what, gesture] of gestures) await refusesAndWritesNothing(gesture, 'commitment_not_found', what)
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
