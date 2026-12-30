import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createAccount } from '@abacus/core/services/accounts'
import { createActivity } from '@abacus/core/services/catalog'
import { declareMovement, listMovements } from '@abacus/core/services/movements'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  createActor,
  editActor,
  listActors,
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

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('an actor corrects its name and its activity, and the history stays put', async () => {
  const { userId } = person
  const freelance = await createActivity(userId, { name: 'Freelance' })
  const account = await createAccount({ userId, name: 'Courant', behavior: 'payment' })
  const actor = await createActor(person, { name: 'ACME Crop' })
  await declareMovement(userId, {
    happenedOn: '2026-02-10',
    amount: 900,
    sourceActorId: actor.id,
    targetAccountId: account.id,
  })

  const fixed = await editActor(person, { id: actor.id, name: 'ACME Corp', activityId: freelance.id })
  assert.equal(fixed.name, 'ACME Corp')
  assert.equal(fixed.activityId, freelance.id)
  assert.equal(fixed.leftBehind, 1)

  // The typo stops resolving; attaching the activity does not reclassify what
  // was already written under it.
  assert.equal((await listActors(person, { name: 'ACME Corp' })).actors[0]?.id, actor.id)
  assert.deepEqual((await listActors(person, { name: 'ACME Crop' })).actors, [])
  assert.equal((await listMovements(userId))[0]?.activityId, null)

  // Once nothing changes any more, nothing new is left behind.
  assert.equal((await editActor(person, { id: actor.id, note: 'client' })).leftBehind, 0)
})

test('what a correction does not state stays, and null clears', async () => {
  const activity = await createActivity(person.userId, { name: 'Freelance' })
  const { id } = await createActor(person, {
    name: 'ACME',
    note: 'pays late',
    activityId: activity.id,
    invoiceVatRate: 20,
    invoiceWithholdingRate: 15,
  })
  const stated = {
    id,
    name: 'ACME',
    note: 'pays late',
    activityId: activity.id,
    invoiceVatRate: '20.00',
    invoiceWithholdingRate: '15.00',
    leftBehind: 0,
  }
  // An interface passes on what it was not given as undefined.
  assert.deepEqual(await editActor(person, { id, name: undefined, note: undefined }), stated)
  assert.deepEqual(await editActor(person, { id, invoiceVatRate: 0 }), { ...stated, invoiceVatRate: '0.00' })
  assert.deepEqual(
    await editActor(person, {
      id,
      note: null,
      activityId: null,
      invoiceVatRate: null,
      invoiceWithholdingRate: null,
    }),
    {
      ...stated,
      note: null,
      activityId: null,
      invoiceVatRate: null,
      invoiceWithholdingRate: null,
    },
  )
})

test('a refused correction changes nothing, the name it came with included', async () => {
  const theirs = await createActivity(stranger.userId, { name: 'Theirs' })
  const { id } = await createActor(person, { name: 'ACME' })
  await createActor(person, { name: 'Glovo' })
  const before = await listActors(person, {})

  await assert.rejects(editActor(person, { id, name: 'glovo' }), refusal('actor_exists'))
  await assert.rejects(
    editActor(person, { id, name: 'New', activityId: theirs.id }),
    refusal('activity_not_found'),
  )
  await assert.rejects(editActor(person, { id, name: 'New', invoiceVatRate: 101 }), refusal('bad_rate'))
  await assert.rejects(editActor(person, { id, name: '' }), refusal('invalid_input'))
  await assert.rejects(editActor(person, { id: 'not an id', name: 'New' }), refusal('invalid_input'))

  assert.deepEqual(await listActors(person, {}), before)
})
