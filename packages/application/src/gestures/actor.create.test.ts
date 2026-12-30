import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createActivity } from '@abacus/core/services/catalog'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { type Context, contextFor, createActor, listActors, Refusal, type RefusalCode } from '../index.ts'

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

const MISSING = '00000000-0000-4000-8000-000000000000'

test('an actor is declared with its other names and what it does to an invoice', async () => {
  const activity = await createActivity(person.userId, { name: 'Freelance' })
  const created = await createActor(person, {
    name: '  ACME ',
    aliases: ['ACME Corp', 'Acme SAS'],
    note: 'pays late',
    activityId: activity.id,
    invoiceVatRate: 20,
    invoiceWithholdingRate: 15.5,
  })
  assert.deepEqual(created, {
    id: created.id,
    name: 'ACME',
    note: 'pays late',
    activityId: activity.id,
    invoiceVatRate: '20.00',
    invoiceWithholdingRate: '15.50',
  })
  assert.deepEqual((await listActors(person, {})).actors, [
    { ...created, aliases: ['ACME Corp', 'Acme SAS'] },
  ])
})

test('a name is all it takes', async () => {
  const { id, ...rest } = await createActor(person, { name: 'Bakery' })
  assert.ok(id)
  assert.deepEqual(rest, {
    name: 'Bakery',
    note: null,
    activityId: null,
    invoiceVatRate: null,
    invoiceWithholdingRate: null,
  })
})

test('a refused declaration leaves no actor behind, whichever part is refused', async () => {
  const theirs = await createActivity(stranger.userId, { name: 'Theirs' })
  await createActor(person, { name: 'Glovo', aliases: ['glv'] })

  await assert.rejects(createActor(person, { name: 'GLOVO' }), refusal('actor_exists'))
  await assert.rejects(
    createActor(person, { name: 'Other', aliases: ['new', 'GLV'] }),
    refusal('actor_exists'),
  )
  for (const activityId of [theirs.id, MISSING])
    await assert.rejects(createActor(person, { name: 'Other', activityId }), refusal('activity_not_found'))
  for (const rate of [-0.01, 100.01]) {
    await assert.rejects(createActor(person, { name: 'Other', invoiceVatRate: rate }), refusal('bad_rate'))
    await assert.rejects(
      createActor(person, { name: 'Other', invoiceWithholdingRate: rate }),
      refusal('bad_rate'),
    )
  }
  for (const input of [
    { name: '   ' },
    { name: 'x'.repeat(201) },
    { name: 'Other', aliases: [' '] },
    { name: 'Other', activityId: 'not an id' },
  ])
    await assert.rejects(createActor(person, input), refusal('invalid_input'))

  assert.deepEqual(
    (await listActors(person, {})).actors.map(({ name, aliases }) => [name, aliases]),
    [['Glovo', ['glv']]],
  )
})
