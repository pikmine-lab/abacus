import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { categories, contextFor, createCategory, editCategory, Refusal, type RefusalCode } from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('a category is created, corrected and read back, grouped first', async () => {
  const me = await contextFor('first')
  const food = await createCategory(me, { name: ' Food ', groupLabel: 'Everyday' })
  const other = await createCategory(me, { name: 'Misc' })
  assert.deepEqual(await categories(me, {}), [
    { id: food.id, name: 'Food', groupLabel: 'Everyday' },
    { id: other.id, name: 'Misc', groupLabel: null },
  ])

  // What is absent keeps its value, null clears it.
  assert.deepEqual(await editCategory(me, { id: food.id, name: 'Groceries' }), {
    id: food.id,
    name: 'Groceries',
    groupLabel: 'Everyday',
  })
  assert.equal((await editCategory(me, { id: food.id, groupLabel: null })).groupLabel, null)
})

test('a name already taken is refused, and so is a blank one', async () => {
  const me = await contextFor('first')
  await createCategory(me, { name: 'Food' })
  const misc = await createCategory(me, { name: 'Misc' })
  await assert.rejects(createCategory(me, { name: 'food' }), refusal('category_exists'))
  await assert.rejects(editCategory(me, { id: misc.id, name: 'FOOD' }), refusal('category_exists'))
  await assert.rejects(createCategory(me, { name: '  ' }), refusal('invalid_input'))
  assert.equal((await categories(me, {})).length, 2)
})

test('the categories are read in the same number of queries however many there are', async () => {
  const me = await contextFor('first')
  await assertSameQueryCount(
    () => categories(me, {}),
    async (from, to) => {
      await db()`
        insert into ledger.category (user_id, name)
        select 'first', 'Category ' || n from generate_series(${from}::int, ${to}::int) n
      `
    },
  )
})
