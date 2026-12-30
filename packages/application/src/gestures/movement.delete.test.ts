import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { openClaims } from '@abacus/core/services/advances'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  commitments,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createFinancing,
  declareMovement,
  deleteMovement,
  financingSchedule,
  movements,
  Refusal,
  type RefusalCode,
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

/** An expense of 60 euros, all of it owed by a friend. */
async function advance() {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const friend = await createActor(person, { name: 'Friend' })
  const { movement } = await declareMovement(person, {
    happenedOn: '2026-03-01',
    amount: '60',
    sourceAccountId: checking.id,
    targetActor: { name: 'Shop', create: true },
    refundShares: [{ debtor: { id: friend.id }, amount: '60' }],
  })
  return { checking, friend, movement }
}

test('a movement can be deleted unless a refund points at it', async () => {
  const { checking, friend, movement } = await advance()
  const { movement: refund } = await declareMovement(person, {
    happenedOn: '2026-03-05',
    amount: '60',
    sourceActor: { id: friend.id },
    targetAccountId: checking.id,
    refundsMovementId: movement.id,
  })

  await assert.rejects(deleteMovement(person, { id: movement.id }), refusal('refunded_movement'))

  // Removing the refund first frees the advance.
  await deleteMovement(person, { id: refund.id })
  await deleteMovement(person, { id: movement.id })
  assert.equal((await movements(person, {})).movements.length, 0)
})

test('what the deleted movement was owed goes with it', async () => {
  const { movement } = await advance()
  assert.equal((await openClaims(userId)).length, 1)
  await deleteMovement(person, { id: movement.id })
  assert.deepEqual(await openClaims(userId), [])
})

/** A financing of 300 in three lines from January 5th, 2026. */
async function laptop() {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const { commitment } = await createFinancing(person, {
    label: 'Laptop',
    actor: { name: 'Shop', create: true },
    accountId: checking.id,
    totalAmount: '300',
    installmentsTotal: 3,
    firstDueOn: '2026-01-05',
  })
  const { id } = commitment
  const pay = async (happenedOn?: string) =>
    (await confirmOccurrence(person, { id, ...(happenedOn && { happenedOn }) })).movement.id
  /** What the financing says of itself, and what paid each of its lines. */
  const state = async () => {
    const [financing] = (await commitments(person, { activeOnly: false })).commitments
    const { installments } = await financingSchedule(person, { id })
    return {
      settledBy: installments.map(({ movementId }) => movementId),
      dueOn: installments.map(({ dueOn }) => dueOn),
      nextDueOn: financing?.nextDueOn,
      settledOn: financing?.settledOn,
      paid: financing?.progress?.paid,
      remainingDue: financing?.progress?.remainingDue.amount,
    }
  }
  return { pay, state }
}

test('the installment a deleted movement settled is owed again, and is the next one', async () => {
  const { pay, state } = await laptop()
  const movement = await pay()
  assert.deepEqual((await state()).settledBy, [movement, null, null])
  assert.equal((await state()).nextDueOn, '2026-02-05')

  await deleteMovement(person, { id: movement })
  assert.deepEqual(await state(), {
    settledBy: [null, null, null],
    dueOn: ['2026-01-05', '2026-02-05', '2026-03-05'],
    nextDueOn: '2026-01-05',
    settledOn: null,
    paid: 0,
    remainingDue: '300.00',
  })
  assert.equal((await db()`select from commitments.payment`).length, 0)
})

test('a paid-off financing runs again once its last payment is deleted', async () => {
  const { pay, state } = await laptop()
  await pay()
  await pay()
  const last = await pay('2026-03-07')
  assert.deepEqual([(await state()).settledOn, (await state()).remainingDue], ['2026-03-07', '0.00'])

  await deleteMovement(person, { id: last })
  const { settledOn, nextDueOn, remainingDue } = await state()
  // Owed again on the day it was paid: that is what the line last said.
  assert.deepEqual([settledOn, nextDueOn, remainingDue], [null, '2026-03-07', '100.00'])
})

test('what is not a movement of the person is not found, and stays', async () => {
  const { movement } = await advance()
  await assert.rejects(deleteMovement(stranger, { id: movement.id }), refusal('movement_not_found'))
  await assert.rejects(
    deleteMovement(person, { id: '00000000-0000-4000-8000-000000000000' }),
    refusal('movement_not_found'),
  )
  await assert.rejects(deleteMovement(person, { id: 'not an id' }), refusal('invalid_input'))
  assert.equal((await movements(person, {})).movements.length, 1)
  assert.equal((await openClaims(userId)).length, 1)
})
