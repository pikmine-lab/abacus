import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { closeActivity, createActivity } from '@abacus/core/services/catalog'
import { closeDb, db, inTransaction } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  changeCommitmentAccount,
  closeAccount,
  closeShare,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createFinancing,
  createSubscription,
  declareMovement,
  dropSharePlan,
  editActor,
  movements,
  planShare,
  Refusal,
  type RefusalCode,
  refundShare,
  removeShare,
  setTimeZone,
  unlinkRefund,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

const NOBODY = '00000000-0000-4000-8000-000000000000'

let person: Context
let stranger: Context
let checking: string
let friend: string

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
  checking = (await createAccount(person, { name: 'Checking', behavior: 'payment' })).id
  friend = (await createActor(person, { name: 'Friend' })).id
})
afterEach(() => mock.timers.reset())
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => {
  assert.ok(error instanceof Refusal, String(error))
  assert.equal(error.code, code)
  return true
}

const euros = (amount: string) => ({ amount, currency: 'EUR' })

/** An expense of 80 euros on March 1st, 60 of them owed by the friend: its id, and that of the share. */
async function advance(owed = '60') {
  const { movement } = await declareMovement(person, {
    happenedOn: '2026-03-01',
    amount: '80',
    sourceAccountId: checking,
    targetActor: { name: 'Shop', create: true },
    refundShares: [{ debtor: { id: friend }, amount: owed }],
  })
  const [share] = await recoveries.sharesOn(db(), 'first', { movementIds: [movement.id] })
  return { expense: movement.id, share: share?.id ?? assert.fail('a share was stated') }
}

/** A subscription, and the share of each of its occurrences the friend owes: a rule, not a claim. */
async function subscribed() {
  const { commitment } = await createSubscription(person, {
    label: 'Music',
    actor: { name: 'Shop', create: true },
    accountId: checking,
    amount: '10',
    periodUnit: 'month',
    firstDueOn: '2026-03-05',
    refundShares: [{ debtor: { id: friend }, amount: '5' }],
  })
  const [rule] = await recoveries.sharesOn(db(), 'first', { commitmentIds: [commitment.id] })
  return { commitment: commitment.id, rule: rule?.id ?? assert.fail('a rule was stated') }
}

/** An income of the friend, tied to nothing unless told otherwise. */
async function received(amount: string, more: { reservesCommitmentId?: string } = {}) {
  const { movement } = await declareMovement(person, {
    happenedOn: '2026-03-10',
    amount,
    sourceActor: { id: friend },
    targetAccountId: checking,
    ...more,
  })
  return movement.id
}

/** What the version in service writes when it ties an income: the column, and nothing else. */
const tiedAlone = (movementId: string, shareId: string) =>
  db()`update ledger.movement set refunds_share_id = ${shareId} where id = ${movementId}`

const claims = () => recoveries.openClaims(db(), 'first', person.today)
const planOf = async (share: string) =>
  ((await recoveries.plansOf(db(), 'first', [share])).get(share) ?? []).map(
    ({ dueOn, amount }) => `${dueOn} ${amount}`,
  )

/** What each income is tied to, as the module says it and as the columns do: the same, always. */
async function links() {
  const [tables, columns] = await Promise.all([
    db()`
      select id, r.share_id, f.commitment_id from ledger.movement m
      left join recoveries.refund r on r.movement_id = m.id
      left join recoveries.reserve_funding f on f.movement_id = m.id order by id
    `,
    db()`
      select id, refunds_share_id as share_id, reserves_commitment_id as commitment_id
      from ledger.movement order by id
    `,
  ])
  assert.deepEqual([...tables], [...columns])
  return Object.fromEntries(
    tables.flatMap(({ id, shareId, commitmentId }) =>
      shareId || commitmentId ? [[id, shareId ?? commitmentId]] : [],
    ),
  )
}

/** Everything a gesture on a share may write. */
const kept = async () =>
  JSON.stringify([
    await db()`select * from ledger.movement order by id`,
    await db()`select * from recoveries.advance_share order by id`,
    await db()`select * from recoveries.advance_share_installment order by share_id, position`,
    await db()`select * from recoveries.refund order by movement_id`,
    await db()`select * from recoveries.reserve_funding order by movement_id`,
  ])

/** Refuses, and leaves everything as it was. */
async function refuses(work: () => Promise<unknown>, code: RefusalCode) {
  const before = await kept()
  await assert.rejects(work(), refusal(code))
  assert.equal(await kept(), before)
}

test('a refund defaults to what is still owed, and closes the claim in steps', async () => {
  const { expense, share } = await advance()
  const [claim] = await claims()
  assert.equal(claim?.movement?.id, expense)
  await refundShare(person, { id: share, amount: '20', on: '2026-03-15' })
  assert.equal((await claims())[0]?.refunded, '20.00')

  // No amount given: what is left of the claim, not of the expense.
  const { movement } = await refundShare(person, { id: share, on: '2026-03-16' })
  assert.deepEqual(movement, {
    id: movement.id,
    kind: 'income',
    happenedOn: '2026-03-16',
    purchasedOn: null,
    awaitingDebit: false,
    amount: euros('40.00'),
    original: null,
    vat: null,
    sourceAccountId: null,
    sourceActorId: friend,
    targetAccountId: checking,
    targetActorId: null,
    categoryId: null,
    cardId: null,
    note: null,
    accrualMonth: null,
    ghost: false,
    activityId: null,
    invoiceId: null,
    commitmentId: null,
    reservesCommitmentId: null,
    refundsShareId: share,
    balanceCheckId: null,
  })
  assert.deepEqual(await claims(), [])
  assert.deepEqual(Object.values(await links()), [share, share])
})

test('a refund without a day is dated, and lands on the account in force, on the day of the person', async () => {
  // Already November 1st in Auckland, still October 31st in New York.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  const livingIn = async (timeZone: string) => {
    await setTimeZone(person, { timeZone })
    return await contextFor('first')
  }
  const auckland = await livingIn('Pacific/Auckland')
  const joint = await createAccount(person, { name: 'Joint', behavior: 'payment' })
  const { commitment } = await createFinancing(person, {
    label: 'Laptop',
    actor: { name: 'Shop', create: true },
    accountId: checking,
    totalAmount: '300',
    installmentsTotal: 3,
    firstDueOn: '2026-11-05',
    refundShares: [{ debtor: { id: friend }, amount: '300', perOccurrence: false }],
  })
  const [share] = await recoveries.sharesOn(db(), 'first', { commitmentIds: [commitment.id] })
  const id = share?.id ?? assert.fail('a share was stated')
  await changeCommitmentAccount(auckland, { id: commitment.id, accountId: joint.id })

  const { movement: late } = await refundShare(auckland, { id, amount: '100' })
  assert.deepEqual([late.happenedOn, late.targetAccountId], ['2026-11-01', joint.id])
  const { movement: early } = await refundShare(await livingIn('America/New_York'), { id, amount: '100' })
  assert.deepEqual([early.happenedOn, early.targetAccountId], ['2026-10-31', checking])
})

test('a refund of an expense without a day is dated today, not on the day of the purchase', async () => {
  const { share } = await advance()
  assert.equal((await refundShare(person, { id: share })).movement.happenedOn, person.today)
})

test('a refund takes the activity of the person it comes from, and nothing of it stays when that is refused', async () => {
  const { share } = await advance()
  const { id: activityId } = await createActivity('first', { name: 'Choir' })
  await editActor(person, { id: friend, activityId })
  const { movement } = await refundShare(person, { id: share, amount: '20', on: '2026-03-15' })
  assert.equal(movement.activityId, activityId)

  await closeActivity('first', activityId, '2026-03-20')
  await refuses(() => refundShare(person, { id: share, on: '2026-03-21' }), 'activity_closed')
})

test('a share paid back in full is not paid back again, whatever else is wrong with the refund', async () => {
  const { share } = await advance()
  await refuses(() => refundShare(person, { id: share, amount: '60.01' }), 'refund_above_share')
  await refuses(() => refundShare(person, { id: share, amount: '0.001' }), 'bad_amount')
  await refundShare(person, { id: share, on: '2026-03-15' })

  await refuses(() => refundShare(person, { id: share }), 'advance_settled')
  await refuses(() => refundShare(person, { id: share, amount: '60' }), 'advance_settled')
  await refuses(() => refundShare(person, { id: share, amount: '0.001' }), 'advance_settled')
  await closeAccount(person, { id: checking, closedOn: '2026-03-31' })
  await refuses(() => refundShare(person, { id: share, amount: '60', on: '2026-04-15' }), 'advance_settled')
})

test('"refunded" said four times at once writes one income', async () => {
  const { share } = await advance()
  const answers = await Promise.allSettled(
    Array.from({ length: 4 }, () => refundShare(person, { id: share, amount: '60' })),
  )
  assert.equal(answers.filter(({ status }) => status === 'fulfilled').length, 1)
  for (const answer of answers) if (answer.status === 'rejected') refusal('advance_settled')(answer.reason)
  assert.deepEqual(Object.values(await links()), [share])
})

test('a share dropped by name leaves its refunds as plain incomes', async () => {
  const { expense, share } = await advance()
  await planShare(person, { id: share, count: 2, firstDueOn: '2026-04-01' })
  const paid = []
  for (const on of ['2026-03-15', '2026-03-16', '2026-03-17'])
    paid.push((await refundShare(person, { id: share, amount: '10', on })).movement.id)

  assert.deepEqual(await removeShare(person, { id: share }), { becameIncomes: paid.toSorted() })
  assert.deepEqual(await links(), {})
  assert.equal((await db()`select from recoveries.advance_share`).length, 0)
  const listed = await movements(person, { kind: 'income', unlinked: true })
  assert.deepEqual(listed.movements.map(({ id }) => id).toSorted(), paid.toSorted())
  assert.deepEqual((await movements(person, { kind: 'expense' })).movements[0]?.id, expense)

  const { share: neverPaid } = await advance()
  assert.deepEqual(await removeShare(person, { id: neverPaid }), { becameIncomes: [] })
  await refuses(() => removeShare(person, { id: neverPaid }), 'claim_not_found')
})

test('a share is dropped with a refund only the version in service knew', async () => {
  const { share } = await advance()
  const known = (await refundShare(person, { id: share, amount: '10' })).movement.id
  const unknown = await received('20')
  await tiedAlone(unknown, share)

  assert.deepEqual(await removeShare(person, { id: share }), {
    becameIncomes: [known, unknown].toSorted(),
  })
  assert.deepEqual(await links(), {})
})

test('what the version in service saw come back on a share is not paid back twice', async () => {
  const { share } = await advance()
  await tiedAlone(await received('50'), share)
  await assert.rejects(refundShare(person, { id: share, amount: '60' }), refusal('refund_above_share'))
  const { movement } = await refundShare(person, { id: share })
  assert.equal(movement.amount.amount, '10.00')
  assert.equal(Object.keys(await links()).length, 2)

  const { share: settled } = await advance()
  await tiedAlone(await received('60'), settled)
  await assert.rejects(refundShare(person, { id: settled }), refusal('advance_settled'))
})

test('a claim is planned in equal payments or line by line, the last plan replacing the others', async () => {
  const { share } = await advance('50')
  assert.deepEqual(await planShare(person, { id: share, count: 3, firstDueOn: '2026-01-31' }), {
    plan: [
      { dueOn: '2026-01-31', amount: euros('16.66') },
      { dueOn: '2026-02-28', amount: euros('16.66') },
      { dueOn: '2026-03-28', amount: euros('16.68') },
    ],
  })
  await planShare(person, {
    id: share,
    count: 2,
    firstDueOn: '2026-04-01',
    periodUnit: 'week',
    periodCount: 2,
  })
  assert.deepEqual(await planOf(share), ['2026-04-01 25.00', '2026-04-15 25.00'])

  const lines = [
    { dueOn: '2026-05-01', amount: '10' },
    { dueOn: '2026-04-20', amount: '40' },
  ]
  assert.deepEqual(await planShare(person, { id: share, lines }), {
    plan: [
      { dueOn: '2026-05-01', amount: euros('10.00') },
      { dueOn: '2026-04-20', amount: euros('40.00') },
    ],
  })
  assert.deepEqual(await planOf(share), ['2026-05-01 10.00', '2026-04-20 40.00'])

  await dropSharePlan(person, { id: share })
  assert.deepEqual(await planOf(share), [])
  await dropSharePlan(person, { id: share })
})

test('a plan that cannot be is refused by its own code, and the one before it stays', async () => {
  const { share: id } = await advance()
  await planShare(person, { id, count: 2, firstDueOn: '2026-04-01' })
  const equal = { id, count: 2, firstDueOn: '2026-04-01' }
  const line = { dueOn: '2026-04-01', amount: '60' }
  const cent = { ...line, amount: '0.01' }
  const refused: [Parameters<typeof planShare>[1], RefusalCode][] = [
    [{ ...equal, firstDueOn: '2026-02-31' }, 'bad_day'],
    [{ ...equal, firstDueOn: '9999-12-15' }, 'bad_day'],
    [{ ...equal, count: 0 }, 'bad_count'],
    [{ ...equal, count: -1 }, 'bad_count'],
    [{ ...equal, count: 1.5 }, 'bad_count'],
    [{ ...equal, count: 1601 }, 'schedule_too_long'],
    [{ ...equal, periodCount: 0 }, 'bad_period'],
    [{ ...equal, periodCount: 1.5 }, 'bad_period'],
    [{ ...equal, periodCount: 121 }, 'bad_period'],
    [{ ...equal, periodUnit: 'day' as 'week' }, 'bad_period'],
    [{ id, lines: [] }, 'schedule_empty'],
    [{ id, lines: [{ ...line, dueOn: '2026-02-31' }] }, 'bad_day'],
    [{ id, lines: [{ ...line, amount: '0' }] }, 'bad_amount'],
    [
      {
        id,
        lines: [
          { ...line, amount: '59.996' },
          { ...line, amount: '0.004' },
        ],
      },
      'bad_amount',
    ],
    [{ id, lines: [{ ...line, amount: '59.99' }] }, 'schedule_sum_mismatch'],
    [{ id, lines: Array(1601).fill(cent) }, 'schedule_too_long'],
  ]
  for (const [said, code] of refused) await refuses(() => planShare(person, said), code)
  assert.deepEqual(await planOf(id), ['2026-04-01 30.00', '2026-05-01 30.00'])

  const { share: small } = await advance('1')
  await refuses(() => planShare(person, { ...equal, id: small, count: 200 }), 'bad_amount')
})

test('a plan says a count and a first day, or its lines, and not both', async () => {
  const { share: id } = await advance()
  const lines = [{ dueOn: '2026-04-01', amount: '60' }]
  for (const said of [
    { id },
    { id, count: 2 },
    { id, firstDueOn: '2026-04-01' },
    { id, periodUnit: 'month' as const, periodCount: 1 },
    { id, lines, count: 1, firstDueOn: '2026-04-01' },
    { id, lines, periodCount: 2 },
  ])
    await refuses(() => planShare(person, said), 'invalid_input')
})

test('the longest plan, and the widest rhythm, are accepted', async () => {
  const { share: id } = await advance()
  const day = { dueOn: '2026-04-01' }
  const lines = [...Array(1599).fill({ ...day, amount: '0.01' }), { ...day, amount: '44.01' }]
  assert.equal((await planShare(person, { id, lines })).plan.length, 1600)
  const longest = await planShare(person, { id, count: 1600, firstDueOn: '2026-04-01', periodUnit: 'week' })
  assert.equal(longest.plan.length, 1600)
  const { plan } = await planShare(person, { id, count: 2, firstDueOn: '2026-04-01', periodCount: 120 })
  assert.deepEqual(
    plan.map(({ dueOn }) => dueOn),
    ['2026-04-01', '2036-04-01'],
  )
})

test('a claim written off is no longer awaited, keeps what came back on it, and can still be planned', async () => {
  const { share } = await advance()
  await refundShare(person, { id: share, amount: '20' })
  assert.equal(await closeShare(person, { id: share }), undefined)
  assert.deepEqual(await claims(), [])
  const [written] = await recoveries.sharesOn(db(), 'first', { ids: [share] })
  assert.deepEqual([written?.closed, written?.amount, written?.refunded], [true, '60.00', '20.00'])

  await closeShare(person, { id: share })
  assert.equal((await planShare(person, { id: share, count: 1, firstDueOn: '2026-04-01' })).plan.length, 1)
})

test('an income taken off what it pays back or was received for is a plain income again', async () => {
  const { share } = await advance()
  const { movement: refund } = await refundShare(person, { id: share, on: '2026-03-15' })
  const { commitment } = await subscribed()
  const reserve = await received('25', { reservesCommitmentId: commitment })
  assert.deepEqual(await links(), { [refund.id]: share, [reserve]: commitment })

  assert.deepEqual(await unlinkRefund(person, { movementId: refund.id }), {
    movement: { ...refund, refundsShareId: null },
  })
  assert.deepEqual(await links(), { [reserve]: commitment })
  assert.equal((await claims())[0]?.remaining, '60.00')

  const { movement: freed } = await unlinkRefund(person, { movementId: reserve })
  assert.deepEqual([freed.id, freed.reservesCommitmentId], [reserve, null])
  assert.deepEqual(await links(), {})
  // Tied to nothing, it stays as it is.
  assert.deepEqual(await unlinkRefund(person, { movementId: reserve }), { movement: freed })
})

test('an income is not unlinked while the rest of it breaks a rule: its account, its activity or its VAT', async () => {
  const { share } = await advance()
  const { id: activityId } = await createActivity('first', {
    name: 'Freelance',
    kind: 'business',
    vatRegistered: true,
  })
  await editActor(person, { id: friend, activityId })
  const { movement } = await refundShare(person, { id: share, amount: '20', on: '2026-03-15' })
  const unlink = () => unlinkRefund(person, { movementId: movement.id })
  const { commitment } = await subscribed()
  const reserve = await received('25', { reservesCommitmentId: commitment })
  await db()`update ledger.movement set vat_amount = 1 where id = ${movement.id}`

  await db()`update activity set vat_registered = false where id = ${activityId}`
  await refuses(unlink, 'vat_needs_registered_activity')
  // Of several faults, the activity is said before the VAT, and the account before both.
  await closeActivity('first', activityId, '2026-03-01')
  await refuses(unlink, 'activity_closed')
  await closeAccount(person, { id: checking, closedOn: '2026-03-05' })
  await refuses(unlink, 'account_closed')
  await refuses(() => unlinkRefund(person, { movementId: reserve }), 'account_closed')
})

/** Waits until a connection to this database waits for a lock. */
async function waiting(): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()`
      select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row) return
  }
  assert.fail('nobody waited')
}

test('unlinking a movement that paid an occurrence waits for its commitment, without holding the movement', async () => {
  const { commitment } = await subscribed()
  const { movement } = await confirmOccurrence(person, { id: commitment })
  let late: ReturnType<typeof unlinkRefund> | undefined
  // As a correction does: the commitment, then the movement that paid it.
  await inTransaction(async (tx) => {
    await tx`select from commitments.commitment where id = ${commitment} for update`
    late = unlinkRefund(person, { movementId: movement.id })
    late.catch(() => {})
    await waiting()
    await tx`select from ledger.movement where id = ${movement.id} for update nowait`
  })
  assert.deepEqual(await late, { movement })
})

test('an income is taken off a share only the version in service tied it to', async () => {
  const { share } = await advance()
  const income = await received('20')
  await tiedAlone(income, share)
  const { movement } = await unlinkRefund(person, { movementId: income })
  assert.equal(movement.refundsShareId, null)
  assert.deepEqual(await links(), {})
})

test('the rule of a commitment is dropped by name, and is no claim to plan, pay back or write off', async () => {
  const { rule: id } = await subscribed()
  await refuses(() => planShare(person, { id, count: 1, firstDueOn: '2026-04-01' }), 'claim_is_a_rule')
  await refuses(() => dropSharePlan(person, { id }), 'claim_is_a_rule')
  await refuses(() => refundShare(person, { id }), 'claim_is_a_rule')
  await refuses(() => closeShare(person, { id }), 'claim_is_a_rule')
  assert.deepEqual(await removeShare(person, { id }), { becameIncomes: [] })
  assert.equal((await db()`select from recoveries.advance_share`).length, 0)
})

test('what is no share or no movement of the person is not found, and stays', async () => {
  const { share } = await advance()
  await planShare(person, { id: share, count: 2, firstDueOn: '2026-04-01' })
  const { movement } = await refundShare(person, { id: share, amount: '20' })
  const { rule } = await subscribed()
  const equal = { count: 1, firstDueOn: '2026-04-01' }
  const onShare = [
    (who: Context, id: string) => removeShare(who, { id }),
    (who: Context, id: string) => planShare(who, { id, ...equal }),
    (who: Context, id: string) => dropSharePlan(who, { id }),
    (who: Context, id: string) => refundShare(who, { id, amount: '1' }),
    (who: Context, id: string) => closeShare(who, { id }),
  ]
  const unlink = (who: Context, movementId: string) => unlinkRefund(who, { movementId })

  for (const gesture of onShare) {
    for (const id of [share, rule]) await refuses(() => gesture(stranger, id), 'claim_not_found')
    for (const id of [NOBODY, movement.id]) await refuses(() => gesture(person, id), 'claim_not_found')
    await refuses(() => gesture(person, 'not an id'), 'invalid_input')
  }
  await refuses(() => unlink(stranger, movement.id), 'movement_not_found')
  for (const id of [NOBODY, share]) await refuses(() => unlink(person, id), 'movement_not_found')
  await refuses(() => unlink(person, 'not an id'), 'invalid_input')
})
