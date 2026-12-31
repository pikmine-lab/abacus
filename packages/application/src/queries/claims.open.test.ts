import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeShare, setShareSchedule } from '@abacus/core/services/advances'
import { refundShare } from '@abacus/core/services/movements'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  changeCommitmentAccount,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createCard,
  createFinancing,
  createSubscription,
  declareMovement,
  openClaims,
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
let other: Context

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  // The day every claim below is read on.
  const today = '2026-03-15' as CalendarDate
  me = { ...(await contextFor('first')), today }
  other = { ...(await contextFor('second')), today }
})
after(async () => {
  await empty()
  await closeDb()
})

const eur = (amount: string) => ({ amount, currency: 'EUR' })
const NOTHING = { claims: [], total: eur('0.00') }

async function ledger(person = me) {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const joint = await createAccount(person, { name: 'Joint', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  const lea = await createActor(person, { name: 'Lea' })
  const marc = await createActor(person, { name: 'Marc' })
  /** An expense, and what each of these people owes of it. */
  const advance = async (
    amount: string,
    owed: [debtor: { id: string }, amount: string][],
    more: Partial<Parameters<typeof declareMovement>[1]> = {},
  ) =>
    (
      await declareMovement(person, {
        happenedOn: '2026-03-01',
        amount,
        sourceAccountId: checking.id,
        targetActor: { id: shop.id },
        refundShares: owed.map(([debtor, owes]) => ({ debtor: { id: debtor.id }, amount: owes })),
        ...more,
      })
    ).movement
  return { checking, joint, shop, lea, marc, advance }
}

const claimOf = async (debtor: { id: string }, person = me) =>
  (await openClaims(person, {})).claims.find(({ debtorActorId }) => debtorActorId === debtor.id) ??
  assert.fail('owes nothing')

test('a claim says who owes what, on what, and where it comes back', async () => {
  const { checking, shop, lea, marc, advance } = await ledger()
  const dinner = await advance(
    '120',
    [
      [lea, '60'],
      [marc, '30.5'],
    ],
    { note: 'Birthday' },
  )
  const { id } = await claimOf(lea)
  await refundShare(me.userId, id, { amount: 20, on: '2026-03-08' })
  await refundShare(me.userId, id, { amount: 5, on: '2026-03-04' })

  const { claims, total } = await openClaims(me, {})
  assert.deepEqual(claims[0], {
    id,
    debtorActorId: lea.id,
    amount: eur('60.00'),
    refunded: eur('25.00'),
    remaining: eur('35.00'),
    lastRefundedOn: '2026-03-08',
    accountId: checking.id,
    movement: {
      id: dinner.id,
      happenedOn: '2026-03-01',
      purchasedOn: null,
      actorId: shop.id,
      amount: eur('120.00'),
      note: 'Birthday',
    },
    commitment: null,
    plan: [],
    nextDue: null,
    late: eur('0.00'),
  })
  assert.deepEqual(
    claims.map(({ debtorActorId, remaining, lastRefundedOn }) => [debtorActorId, remaining, lastRefundedOn]),
    [
      [lea.id, eur('35.00'), '2026-03-08'],
      [marc.id, eur('30.50'), null],
    ],
  )
  assert.deepEqual(total, eur('65.50'))
})

test('a claim on the total of a financing names it, and comes back on the account it hits today', async () => {
  const { checking, joint, shop, lea } = await ledger()
  const { commitment } = await createFinancing(me, {
    ...{ label: 'Sofa', actor: { id: shop.id }, accountId: checking.id },
    ...{ installmentsTotal: 3, totalAmount: '300', firstDueOn: '2026-03-10' },
    refundShares: [{ debtor: { id: lea.id }, amount: '100', perOccurrence: false }],
  })
  await changeCommitmentAccount(me, { id: commitment.id, accountId: joint.id, effectiveOn: '2026-03-16' })

  const claim = await claimOf(lea)
  assert.deepEqual(claim.commitment, { id: commitment.id, label: 'Sofa', totalAmount: eur('300.00') })
  assert.deepEqual([claim.movement, claim.accountId], [null, checking.id])
  const tomorrow = { ...me, today: '2026-03-16' as CalendarDate }
  assert.equal((await claimOf(lea, tomorrow)).accountId, joint.id)
})

test('a plan says what comes next and what is late, as of today', async () => {
  const { lea, advance } = await ledger()
  await advance('100', [[lea, '90']])
  const { id } = await claimOf(lea)
  await setShareSchedule(me.userId, id, {
    lines: [
      { dueOn: '2026-03-10', amount: 30 },
      { dueOn: '2026-03-20', amount: 60 },
    ],
  })
  const plan = [
    { dueOn: '2026-03-10', amount: eur('30.00') },
    { dueOn: '2026-03-20', amount: eur('60.00') },
  ]
  const read = async (person = me) => {
    const { plan, nextDue, late } = await claimOf(lea, person)
    return { plan, nextDue, late }
  }

  assert.deepEqual(await read(), { plan, nextDue: plan[0], late: eur('30.00') })
  await refundShare(me.userId, id, { amount: 40, on: '2026-03-12' })
  const ahead = { dueOn: '2026-03-20', amount: eur('50.00') }
  assert.deepEqual(await read(), { plan, nextDue: ahead, late: eur('0.00') })
  const later = { ...me, today: '2026-03-20' as CalendarDate }
  assert.deepEqual(await read(later), { plan, nextDue: ahead, late: eur('50.00') })
})

test('what is back in full, written off, or a rule for each occurrence is not awaited', async () => {
  const { checking, shop, lea, marc, advance } = await ledger()
  await advance('100', [
    [lea, '50'],
    [marc, '50'],
  ])
  await refundShare(me.userId, (await claimOf(lea)).id, { on: '2026-03-02' })
  await closeShare(me.userId, (await claimOf(marc)).id)
  const { commitment } = await createSubscription(me, {
    ...{ label: 'Music', actor: { id: shop.id }, accountId: checking.id, amount: '20' },
    ...{ periodUnit: 'month' as const, firstDueOn: '2026-03-05' },
    refundShares: [{ debtor: { id: lea.id }, amount: '8' }],
  })
  assert.deepEqual(await openClaims(me, {}), NOTHING)

  // The occurrence is, on its expense.
  const { movement } = await confirmOccurrence(me, { id: commitment.id })
  const { claims, total } = await openClaims(me, {})
  assert.deepEqual([claims.length, claims[0]?.movement?.id, total], [1, movement.id, eur('8.00')])
})

test('the oldest claims come first, by the day of the purchase whatever the day of its debit', async () => {
  const { checking, lea, marc, advance } = await ledger()
  const card = await createCard(me, {
    ...{ name: 'Visa', accountId: checking.id, expiryMonth: '2099-01', debitMode: 'deferred' as const },
    ...{ statementDay: 25, statementShift: 'none' as const, debitDay: 31, debitShift: 'previous' as const },
  })
  await advance('10', [[lea, '5']], { happenedOn: '2026-03-05' })
  await advance('10', [[marc, '5']], { happenedOn: '2026-03-02', cardId: card.id })

  const { claims } = await openClaims(me, {})
  assert.deepEqual(
    claims.map(({ debtorActorId, movement }) => [debtorActorId, movement?.purchasedOn, movement?.happenedOn]),
    [
      [marc.id, '2026-03-02', '2026-03-31'],
      [lea.id, null, '2026-03-05'],
    ],
  )
})

test('nothing someone else is owed is read, nor added up', async () => {
  const { lea, advance } = await ledger()
  await advance('100', [[lea, '50']])
  assert.deepEqual(await openClaims(other, {}), NOTHING)

  const theirs = await ledger(other)
  await theirs.advance('10', [[theirs.lea, '4']])
  assert.deepEqual((await openClaims(other, {})).total, eur('4.00'))
  assert.deepEqual((await openClaims(me, {})).total, eur('50.00'))
})

test('the claims are read in the same number of queries however many there are', async () => {
  const { checking, shop, lea } = await ledger()
  await assertSameQueryCount(
    () => openClaims(me, {}),
    async (from, to) => {
      await db()`
        with numbers as (select n from generate_series(${from}::int, ${to}::int) n),
        paid as (
          insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id)
          select 'first', date '2025-12-31' + n, 10, ${checking.id}, ${shop.id} from numbers returning id
        ),
        bought as (
          insert into commitments.commitment (user_id, kind, label, actor_id, account_id, amount, period_unit,
                                              next_due_on, installments_total, total_amount)
          select 'first', 'financing', 'Purchase ' || n, ${shop.id}, ${checking.id}, 10, 'month', '2026-04-01', 1, 10
          from numbers returning id
        ),
        owed as (
          insert into recoveries.advance_share (user_id, movement_id, commitment_id, debtor_actor_id, amount)
          select 'first', id, null::uuid, ${lea.id}::uuid, 5 from paid
          union all select 'first', null, id, ${lea.id}, 5 from bought
          returning id
        ),
        planned as (
          insert into recoveries.advance_share_installment (share_id, position, due_on, amount)
          select id, 1, '2026-04-01', 5 from owed
        ),
        received as (
          insert into ledger.movement (user_id, happened_on, amount, source_actor_id, target_account_id, refunds_share_id)
          select 'first', '2026-02-01', 1, ${lea.id}, ${checking.id}, id from owed returning id, refunds_share_id
        )
        insert into recoveries.refund (movement_id, share_id) select id, refunds_share_id from received
      `
    },
  )
})
