import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  cancelCommitment,
  commitmentNames,
  confirmOccurrence,
  contextFor,
  createAccount,
  createFinancing,
  createSubscription,
} from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let me: Context
let accountId: string

beforeEach(async () => {
  await empty()
  await db()`delete from market.instrument`
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  me = { ...(await contextFor('first')), today: '2026-03-15' as CalendarDate }
  accountId = (await createAccount(me, { name: 'Checking', behavior: 'payment' })).id
})
after(async () => {
  await empty()
  await db()`delete from market.instrument`
  await closeDb()
})

const actor = { name: 'Shop', create: true }

test('every commitment is named, the ended ones included, the next to fall first', async () => {
  const music = await createSubscription(me, {
    ...{ label: 'Music', actor, accountId, amount: '10', currency: 'USD' },
    periodUnit: 'month',
    firstDueOn: '2026-05-01',
  })
  const press = await createSubscription(me, {
    ...{ label: 'Press', actor, accountId, amount: '10' },
    periodUnit: 'month',
    firstDueOn: '2026-04-01',
  })
  await cancelCommitment(me, { id: press.commitment.id, effectiveOn: '2026-03-10' })
  const lamp = await createFinancing(me, {
    ...{ label: 'Lamp', actor, accountId, totalAmount: '40', installmentsTotal: 1 },
    firstDueOn: '2026-02-01',
  })
  await confirmOccurrence(me, { id: lamp.commitment.id })
  // Written in another order than it falls due: the next line is the oldest one.
  const sofa = await createFinancing(me, {
    ...{ label: 'Sofa', actor, accountId, installmentsTotal: 2, firstDueOn: '2026-04-20' },
    installments: [
      { dueOn: '2026-04-20', amount: '100' },
      { dueOn: '2026-03-20', amount: '150.50' },
    ],
  })
  await db()`delete from market.instrument`

  const running = { totalAmount: null, cancelledOn: null, settledOn: null }
  const eur = (amount: string) => ({ amount, currency: 'EUR' })
  assert.deepEqual((await commitmentNames(me, {})).commitments, [
    {
      ...{ ...running, id: lamp.commitment.id, label: 'Lamp', kind: 'financing', nextDueOn: '2026-02-01' },
      ...{ totalAmount: eur('40.00'), settledOn: '2026-02-01' },
    },
    {
      ...{ ...running, id: sofa.commitment.id, label: 'Sofa', kind: 'financing', nextDueOn: '2026-03-20' },
      totalAmount: eur('250.50'),
    },
    {
      ...{
        ...running,
        id: press.commitment.id,
        label: 'Press',
        kind: 'subscription',
        nextDueOn: '2026-04-01',
      },
      cancelledOn: '2026-03-10',
    },
    { ...running, id: music.commitment.id, label: 'Music', kind: 'subscription', nextDueOn: '2026-05-01' },
  ])
  // No rate is read for a name.
  assert.equal((await db()`select from market.instrument`).length, 0)
  assert.deepEqual(await commitmentNames(await contextFor('second'), {}), { commitments: [] })
})

test('the names send as many queries for ten commitments as for one', async () => {
  await createSubscription(me, {
    ...{ label: 'Music', actor, accountId, amount: '10' },
    periodUnit: 'month',
    firstDueOn: '2026-05-01',
  })
  await assertSameQueryCount(
    () => commitmentNames(me, {}),
    async (from, to) => {
      await db()`
        insert into commitments.commitment (user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on)
        select 'first', 'subscription', 'Music ' || n, c.actor_id, c.account_id, 10, 'month', '2026-05-01'
        from commitments.commitment c, generate_series(${from}::int, ${to}::int) n where c.label = 'Music'
      `
    },
    1,
  )
})
