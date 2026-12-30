import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createActivity } from '@abacus/core/services/catalog'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { type Context, contextFor, createActor, listActors, Refusal, type RefusalCode } from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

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

test('an actor is read with the names that also resolve to it', async () => {
  const freelance = await createActivity(person.userId, { name: 'Freelance' })
  await createActor(person, { name: "McDonald's", aliases: ['Macdo', 'McDo'] })
  await createActor(person, { name: 'ACME', activityId: freelance.id, invoiceVatRate: 20 })

  const { actors, close } = await listActors(person, {})
  assert.deepEqual(
    actors.map((a) => [a.name, a.aliases]),
    [
      ['ACME', []],
      ["McDonald's", ['Macdo', 'McDo']],
    ],
  )
  assert.equal(actors[0]?.activityId, freelance.id)
  assert.equal(actors[0]?.invoiceVatRate, '20.00')
  assert.deepEqual(close, [])
})

test('a name gives the actor that answers to it, or the closest ones', async () => {
  const martin = await createActor(person, {
    name: 'Boulangerie Martin',
    aliases: ['Martin'],
    invoiceVatRate: 20,
    invoiceWithholdingRate: 15.5,
  })
  await createActor(person, { name: 'Boulangerie Durand' })
  await createActor(stranger, { name: 'Boulangerie Marti' })

  for (const name of ['boulangerie martin', ' MARTIN '])
    assert.deepEqual(await listActors(person, { name }), {
      actors: [{ ...martin, aliases: ['Martin'] }],
      close: [],
    })

  const { actors, close } = await listActors(person, { name: 'Boulangerie Marti' })
  assert.deepEqual(actors, [])
  assert.deepEqual(
    close.map(({ name, aliases }) => [name, aliases]),
    [
      ['Boulangerie Martin', ['Martin']],
      ['Boulangerie Durand', []],
    ],
  )
  // Whichever way it is reached, an actor comes with what it does to an invoice.
  assert.deepEqual([martin.invoiceVatRate, martin.invoiceWithholdingRate], ['20.00', '15.50'])
  assert.deepEqual([close[0]?.invoiceVatRate, close[0]?.invoiceWithholdingRate], ['20.00', '15.50'])

  assert.deepEqual(await listActors(person, { name: 'Xyz' }), { actors: [], close: [] })
  await assert.rejects(listActors(person, { name: ' ' }), refusal('invalid_input'))
})

test('a name that is also the alias of another actor leads to the one that bears it', async () => {
  // Enough pairs that an order left to chance would show.
  for (let pair = 0; pair < 8; pair += 1) {
    await createActor(person, { name: `Holder ${pair}`, aliases: [`Shared ${pair}`] })
    const named = await createActor(person, { name: `Shared ${pair}` })
    assert.equal((await listActors(person, { name: `shared ${pair}` })).actors[0]?.id, named.id)
  }
})

test('as many queries are sent for ten actors as for a hundred', async () => {
  const add = async (from: number, to: number) => {
    await db()`
      with added as (
        insert into ledger.actor (user_id, name)
        select 'first', 'Actor ' || n from generate_series(${from}::int, ${to}::int) n returning id, name
      )
      insert into ledger.actor_alias (user_id, actor_id, alias) select 'first', id, 'Also ' || name from added
    `
  }
  await assertSameQueryCount(() => listActors(person, {}), add)
})
