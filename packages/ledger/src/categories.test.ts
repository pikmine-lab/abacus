import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { closeDb, db, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { createCategory, editCategory, findOrCreateCategory, listCategories } from './categories.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'categories-owner'
const STRANGER = 'categories-stranger'
const MISSING = '00000000-0000-4000-8000-000000000000'

const emptyCategories = () => db()`delete from ledger.category where user_id in (${OWNER}, ${STRANGER})`

async function empty(): Promise<void> {
  await emptyCategories()
  await db()`delete from auth_user where id in (${OWNER}, ${STRANGER})`
}

before(async () => {
  await empty()
  for (const id of [OWNER, STRANGER])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
})
beforeEach(emptyCategories)
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const names = async (userId = OWNER) => (await listCategories(db(), userId)).map((c) => c.name)

test('a category renames, and a taken name is refused', async () => {
  const groceries = await createCategory(db(), OWNER, { name: 'Corses', groupLabel: 'Everyday' })
  await createCategory(db(), OWNER, { name: 'Rent' })

  const fixed = await editCategory(db(), OWNER, groceries.id, { name: 'Courses', groupLabel: null })
  assert.equal(fixed.name, 'Courses')
  assert.equal(fixed.groupLabel, null)

  await assert.rejects(editCategory(db(), OWNER, groceries.id, { name: 'rent' }), refusal('category_exists'))
  assert.deepEqual(await names(), ['Courses', 'Rent'])
})

test('what a correction does not name stays, the name in another case is not another name', async () => {
  const food = await createCategory(db(), OWNER, { name: 'food', groupLabel: 'Everyday' })
  assert.deepEqual(food, { id: food.id, userId: OWNER, name: 'food', groupLabel: 'Everyday' })

  assert.deepEqual(await editCategory(db(), OWNER, food.id, { name: 'Food' }), { ...food, name: 'Food' })
  assert.deepEqual(await editCategory(db(), OWNER, food.id, { groupLabel: 'Meals' }), {
    ...food,
    name: 'Food',
    groupLabel: 'Meals',
  })
  // An empty correction is not an error: it changes nothing.
  assert.equal((await editCategory(db(), OWNER, food.id, {})).groupLabel, 'Meals')
})

test('category_not_found: the category of someone else is refused as a missing one', async () => {
  const theirs = await createCategory(db(), STRANGER, { name: 'Theirs' })
  for (const id of [theirs.id, MISSING])
    await assert.rejects(editCategory(db(), OWNER, id, { name: 'Mine' }), refusal('category_not_found'))
  assert.deepEqual(await names(STRANGER), ['Theirs'])
})

test('categories are listed group by group, those without one last, and only for their owner', async () => {
  await createCategory(db(), OWNER, { name: 'Loose' })
  await createCategory(db(), OWNER, { name: 'Rent', groupLabel: 'Home' })
  await createCategory(db(), OWNER, { name: 'Restaurants', groupLabel: 'Food' })
  await createCategory(db(), OWNER, { name: 'Bread', groupLabel: 'Food' })
  await createCategory(db(), STRANGER, { name: 'Bread' })
  assert.deepEqual(await names(), ['Bread', 'Restaurants', 'Rent', 'Loose'])
})

test('a category is found by its name whatever the case, and created when nobody has it', async () => {
  const levies = await createCategory(db(), OWNER, { name: 'Cotisations', groupLabel: 'Work' })
  await createCategory(db(), STRANGER, { name: 'Impôts' })

  assert.deepEqual(await findOrCreateCategory(db(), OWNER, 'COTISATIONS'), levies)
  const taxes = await findOrCreateCategory(db(), OWNER, 'Impôts')
  assert.deepEqual(taxes, { id: taxes.id, userId: OWNER, name: 'Impôts', groupLabel: null })
  assert.deepEqual(await findOrCreateCategory(db(), OWNER, 'impôts'), taxes)
  assert.deepEqual(await names(), ['Cotisations', 'Impôts'])
})

test('category_exists: a name recorded with blanks around it is taken, found, and may lose them', async () => {
  const levies = await createCategory(db(), OWNER, { name: ' Cotisations ' })
  const other = await createCategory(db(), OWNER, { name: 'Other' })
  await assert.rejects(createCategory(db(), OWNER, { name: 'cotisations' }), refusal('category_exists'))
  await assert.rejects(
    editCategory(db(), OWNER, other.id, { name: 'Cotisations' }),
    refusal('category_exists'),
  )
  assert.deepEqual(await findOrCreateCategory(db(), OWNER, 'Cotisations'), levies)
  assert.equal((await editCategory(db(), OWNER, levies.id, { name: 'Cotisations' })).name, 'Cotisations')
})

test('of two creations of one name at once, one is refused', async () => {
  const outcomes = await Promise.allSettled(
    ['Rent', 'RENT'].map((name) => inTransaction((tx) => createCategory(tx, OWNER, { name }))),
  )
  const refused = outcomes.filter((outcome) => outcome.status === 'rejected')
  assert.equal(refused.length, 1)
  assert.ok(refusal('category_exists')(refused[0]?.reason))
  assert.equal((await names()).length, 1)
})
