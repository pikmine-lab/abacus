import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  addAlias,
  type Context,
  contextFor,
  createActor,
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

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('an alias leads to its actor from then on', async () => {
  const { id } = await createActor(person, { name: "McDonald's" })
  await addAlias(person, { id, alias: ' Macdo ' })

  const { actors } = await listActors(person, { name: 'MACDO' })
  assert.deepEqual(
    actors.map((actor) => [actor.id, actor.aliases]),
    [[id, ['Macdo']]],
  )
})

test('an alias that leads to an actor already is refused, and so is one that says nothing', async () => {
  const { id } = await createActor(person, { name: 'Glovo', aliases: ['glv'] })
  const other = await createActor(person, { name: 'Uber Eats' })

  await assert.rejects(addAlias(person, { id: other.id, alias: 'GLV' }), refusal('alias_taken'))
  await assert.rejects(addAlias(person, { id, alias: 'glv' }), refusal('alias_taken'))
  await assert.rejects(addAlias(person, { id, alias: '  ' }), refusal('invalid_input'))
  assert.equal((await listActors(person, { name: 'glv' })).actors[0]?.id, id)
})
