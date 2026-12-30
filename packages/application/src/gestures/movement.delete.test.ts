import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createAccount } from '@abacus/core/services/accounts'
import { openClaims } from '@abacus/core/services/advances'
import { confirmNextOccurrence, createFinancing, financingSchedule } from '@abacus/core/services/commitments'
import { listMovements } from '@abacus/core/services/movements'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  createActor,
  declareMovement,
  deleteMovement,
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
  const checking = await createAccount({ userId, name: 'Checking', behavior: 'payment' })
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
  assert.equal((await listMovements(userId)).length, 0)
})

test('what the deleted movement was owed goes with it', async () => {
  const { movement } = await advance()
  assert.equal((await openClaims(userId)).length, 1)
  await deleteMovement(person, { id: movement.id })
  assert.deepEqual(await openClaims(userId), [])
})

test('the installment a deleted movement settled is owed again', async () => {
  const checking = await createAccount({ userId, name: 'Checking', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  const { id } = await createFinancing(userId, {
    label: 'Laptop',
    actorId: shop.id,
    accountId: checking.id,
    totalAmount: 300,
    installmentsTotal: 3,
    firstDueOn: '2026-01-05',
  })
  const settledBy = async () => (await financingSchedule(userId, id)).map(({ movementId }) => movementId)
  const { movement } = await confirmNextOccurrence(userId, id)
  assert.deepEqual(await settledBy(), [movement.id, null, null])

  await deleteMovement(person, { id: movement.id })
  assert.deepEqual(await settledBy(), [null, null, null])
})

test('what is not a movement of the person is not found, and stays', async () => {
  const { movement } = await advance()
  await assert.rejects(deleteMovement(stranger, { id: movement.id }), refusal('movement_not_found'))
  await assert.rejects(
    deleteMovement(person, { id: '00000000-0000-4000-8000-000000000000' }),
    refusal('movement_not_found'),
  )
  await assert.rejects(deleteMovement(person, { id: 'not an id' }), refusal('invalid_input'))
  assert.equal((await listMovements(userId)).length, 1)
  assert.equal((await openClaims(userId)).length, 1)
})
