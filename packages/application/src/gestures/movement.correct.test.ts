import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { openClaims } from '@abacus/core/services/advances'
import { createActivity } from '@abacus/core/services/catalog'
import { refundShare } from '@abacus/core/services/movements'
import { flowTotals } from '@abacus/core/services/reports'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  closeAccount,
  commitments,
  confirmOccurrence,
  contextFor,
  correctMovement,
  createAccount,
  createActor,
  createCategory,
  createFinancing,
  declareMovement,
  financingSchedule,
  listActors,
  movements,
  Refusal,
  type RefusalCode,
  reopenAccount,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let stranger: Context
let userId: string

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
  userId = person.userId
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

type Correction = Omit<Parameters<typeof correctMovement>[1], 'id'>

/** Corrects, and gives the movement alone. */
const corrected = async (id: string, input: Correction) =>
  (await correctMovement(person, { id, ...input })).movement

/** Who the person knows, by name. */
const known = async () => (await listActors(person, {})).actors.map(({ name }) => name).sort()

/** An expense of 90 euros at a shop, with what the test adds to it. */
async function expense(input: Partial<Parameters<typeof declareMovement>[1]> = {}) {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  const { movement } = await declareMovement(person, {
    happenedOn: '2026-02-10',
    amount: '90',
    sourceAccountId: checking.id,
    targetActor: { id: shop.id },
    ...input,
  })
  return { checking, shop, movement }
}

test('what a correction does not state stays, and null clears', async () => {
  const dining = await createCategory(person, { name: 'Dining' })
  const { movement } = await expense({ categoryId: dining.id, note: 'diner', accrualMonth: '2026-01' })

  // An interface passes on what it was not given as undefined.
  assert.deepEqual(
    await correctMovement(person, {
      id: movement.id,
      amount: undefined,
      note: undefined,
      sourceActor: undefined,
    }),
    { movement, createdActors: [] },
  )
  assert.deepEqual(await corrected(movement.id, { note: null, categoryId: null, accrualMonth: null }), {
    ...movement,
    note: null,
    categoryId: null,
    accrualMonth: null,
  })
})

test('a correction names someone new, and gives who it created', async () => {
  const { movement } = await expense()
  const { movement: after, createdActors } = await correctMovement(person, {
    id: movement.id,
    targetActor: { name: 'Bakery', create: true },
    refundShares: [{ debtor: { name: 'Alex', create: true }, amount: '30' }],
  })
  assert.deepEqual(
    createdActors.map(({ name }) => name),
    ['Bakery', 'Alex'],
  )
  assert.equal(after.targetActorId, createdActors[0]?.id)
  const [claim] = await openClaims(userId)
  assert.equal(claim?.share.debtorActorId, createdActors[1]?.id)
})

test('a refused correction leaves the movement as it was, and none of the actors it had created', async () => {
  const { movement } = await expense()
  const bakery = { name: 'Bakery', create: true }
  const refused = (input: Correction, code: RefusalCode) =>
    assert.rejects(
      correctMovement(person, { id: movement.id, ...input }),
      refusal(code),
      JSON.stringify(input),
    )

  // By the ledger, once the counterparty exists.
  await refused({ targetActor: bakery, categoryId: movement.id }, 'category_not_found')
  // By packages/core, once the debtor exists too.
  await refused(
    { targetActor: bakery, refundShares: [{ debtor: { name: 'Alex', create: true }, amount: '91' }] },
    'advance_amount_too_large',
  )
  // Before anything is read.
  await refused({ happenedOn: '2026-02-31' }, 'bad_day')
  await refused({ sourceAccountId: 'checking' }, 'invalid_input')
  await refused({ amount: '0.001' }, 'bad_amount')
  await refused({ vatAmount: 'some' }, 'vat_outside_amount')
  await refused({ accrualMonth: '' }, 'bad_month')

  assert.deepEqual(await known(), ['Shop'])
  assert.deepEqual(await corrected(movement.id, {}), movement)
})

test('only its owner corrects a movement', async () => {
  const { movement } = await expense()
  await assert.rejects(
    correctMovement(stranger, { id: movement.id, amount: '10' }),
    refusal('movement_not_found'),
  )
  assert.deepEqual(await corrected(movement.id, {}), movement)
})

test('correcting a movement re-derives its kind and keeps its origin links', async () => {
  const savings = await createAccount(person, { name: 'Savings', behavior: 'savings' })
  const friend = await createActor(person, { name: 'Friend' })
  const dining = await createCategory(person, { name: 'Dining' })
  const { movement: advance } = await expense({
    categoryId: dining.id,
    refundShares: [{ debtor: { id: friend.id }, amount: '90' }],
    note: 'diner',
  })

  // A typo on the amount and the date, nothing else.
  const fixed = await corrected(advance.id, { amount: '95.5', happenedOn: '2026-02-11' })
  assert.equal(fixed.amount.amount, '95.50')
  assert.equal(fixed.happenedOn, '2026-02-11')
  assert.equal(fixed.kind, 'expense')
  assert.equal(fixed.categoryId, dining.id)
  assert.equal(fixed.note, 'diner')
  // A correction that says nothing about the claim leaves it alone.
  const [share] = (await movements(person, { advances: 'open' })).movements[0]?.shares ?? []
  assert.equal(share?.debtorActorId, friend.id)
  assert.equal(share?.amount.amount, '90.00')

  // Reclassifying the counterparty keeps the row valid and re-derives nothing
  // it should not: an expense stays an expense when the actor changes.
  const other = await createActor(person, { name: 'Other shop' })
  const moved = await corrected(advance.id, { targetActor: { id: other.id } })
  assert.equal(moved.targetActorId, other.id)
  assert.equal(moved.kind, 'expense')

  // Turning it into an internal transfer is refused: the advance link on it
  // only makes sense for an expense. Its category goes, or it would be refused first.
  await assert.rejects(
    correctMovement(person, {
      id: advance.id,
      targetActor: null,
      targetAccountId: savings.id,
      categoryId: null,
    }),
    refusal('advance_is_expense'),
  )
})

test('a claim is correctable, unless a refund already contradicts the correction', async () => {
  const friend = await createActor(person, { name: 'Alex' })
  const other = await createActor(person, { name: 'Sam' })
  const { movement: advance } = await expense({
    amount: '100',
    refundShares: [{ debtor: { id: friend.id }, amount: '100' }],
  })
  const owedByOther = (amount: string) => ({ refundShares: [{ debtor: { id: other.id }, amount }] })
  const refused = (input: Correction, code: RefusalCode) =>
    assert.rejects(correctMovement(person, { id: advance.id, ...input }), refusal(code))

  // The share was wrong, and so was the debtor.
  await corrected(advance.id, owedByOther('40'))
  const [fixed] = await openClaims(userId)
  assert.ok(fixed)
  assert.equal(fixed.share.debtorActorId, other.id)
  assert.equal(fixed.share.amount, '40.00')

  // Never more than what left the account.
  await refused(owedByOther('140'), 'advance_amount_too_large')
  // Not even by correcting the expense below its shares.
  await refused({ amount: '30' }, 'advance_amount_too_large')

  await refundShare(userId, fixed.share.id, { amount: 40, on: '2026-08-21' })

  // What came back is a fact: the claim cannot be dropped under it, nor shrunk
  // below it.
  await refused({ refundShares: null }, 'advance_has_refund')
  await refused(owedByOther('10'), 'advance_below_refunds')
})

test('what was recorded beyond what is owed is corrected on anything but that', async () => {
  const lea = await createActor(person, { name: 'Lea' })
  const { checking, movement } = await expense({
    refundShares: [{ debtor: { id: lea.id }, amount: '30' }],
  })
  const { movement: back } = await declareMovement(person, {
    happenedOn: '2026-02-12',
    amount: '30',
    sourceActor: { id: lea.id },
    targetAccountId: checking.id,
    refundsMovementId: movement.id,
  })
  const owes = (amount: string) => db()`update advance_share set amount = ${amount}`

  await owes('20')
  await corrected(back.id, { note: 'Cash' })
  await assert.rejects(corrected(back.id, { amount: '25' }), refusal('refund_above_share'))

  await owes('100')
  await corrected(movement.id, { note: 'With Lea', amount: '95' })
  await assert.rejects(corrected(movement.id, { amount: '94' }), refusal('advance_amount_too_large'))
})

test('an income taken by its expense keeps the rest of what it says, and is held again to every rule', async () => {
  const activity = await createActivity(userId, { name: 'Freelance', kind: 'business' })
  const { movement } = await expense()
  const savings = await createAccount(person, { name: 'Savings', behavior: 'savings' })
  const { movement: back } = await declareMovement(person, {
    happenedOn: '2026-02-12',
    amount: '30',
    sourceActor: { name: 'Lea', create: true },
    targetAccountId: savings.id,
    activityId: activity.id,
    note: 'Cash',
  })
  const read = async () => (await movements(person, { ids: [back.id] })).movements[0]
  const before = await read()

  await closeAccount(person, { id: savings.id, closedOn: '2026-02-11' })
  await assert.rejects(corrected(movement.id, { refundedBy: [back.id] }), refusal('account_closed'))
  assert.deepEqual(await read(), before)

  await reopenAccount(person, { id: savings.id })
  await corrected(movement.id, { refundedBy: [back.id] })
  const after = await read()
  assert.equal(after?.refundsMovementId, movement.id)
  const { refundsShareId, refundsMovementId } = after ?? {}
  assert.deepEqual(after, { ...before, refundsShareId, refundsMovementId })
})

test('a movement is marked and unmarked after the fact, and a date fix keeps the mark', async () => {
  const account = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const { movement } = await declareMovement(person, {
    happenedOn: '2026-08-12',
    amount: '3200',
    sourceActor: { name: 'Insurer', create: true },
    targetAccountId: account.id,
  })
  const income = async () => (await flowTotals(userId, '2026-08-01', '2026-08-31')).income
  assert.equal(movement.ghost, false)
  assert.equal(await income(), '3200.00')

  const hidden = await corrected(movement.id, { ghost: true })
  assert.equal(hidden.ghost, true)
  assert.equal(await income(), '0.00')

  // Correcting something else keeps what was stated on purpose.
  const moved = await corrected(movement.id, { happenedOn: '2026-08-14' })
  assert.equal(moved.ghost, true)

  const back = await corrected(movement.id, { ghost: false })
  assert.equal(back.ghost, false)
  assert.equal(await income(), '3200.00')
})

test('correcting what paid a line of a financing corrects the line, amount and day', async () => {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const { commitment } = await createFinancing(person, {
    label: 'Kitchen',
    actor: { name: 'Shop', create: true },
    accountId: checking.id,
    installmentsTotal: 3,
    firstDueOn: '2026-02-01',
    installments: [
      { dueOn: '2026-02-01', amount: '1500' },
      { dueOn: '2026-03-05', amount: '900' },
      { dueOn: '2026-04-05', amount: '600' },
    ],
  })
  const { movement } = await confirmOccurrence(person, { id: commitment.id })

  // Typed 1500 instead of 1450, and debited two days late.
  const fixed = await corrected(movement.id, { amount: '1450', happenedOn: '2026-02-03' })
  assert.equal(fixed.commitmentId, commitment.id)

  const { installments } = await financingSchedule(person, { id: commitment.id })
  assert.deepEqual(
    installments.map(({ dueOn, amount, movementId }) => [dueOn, amount.amount, movementId]),
    [
      ['2026-02-03', '1450.00', movement.id],
      ['2026-03-05', '900.00', null],
      ['2026-04-05', '600.00', null],
    ],
  )
  const [financing] = (await commitments(person, {})).commitments
  assert.deepEqual(
    [financing?.totalAmount?.amount, financing?.progress?.paidAmount.amount, financing?.nextDueOn],
    ['2950.00', '1450.00', '2026-03-05'],
  )
})
