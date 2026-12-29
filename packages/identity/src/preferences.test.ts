import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, test } from 'node:test'
import { closeDb, db, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { preferences, setLanguage, setRankingView, setReading, setTimeZone } from './index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const { DEFAULT_TIME_ZONE } = process.env

beforeEach(async () => {
  process.env.DEFAULT_TIME_ZONE = 'America/New_York'
  await db()`delete from identity.user_preference`
  await db()`delete from auth_user`
})
afterEach(() => {
  if (DEFAULT_TIME_ZONE === undefined) delete process.env.DEFAULT_TIME_ZONE
  else process.env.DEFAULT_TIME_ZONE = DEFAULT_TIME_ZONE
})
after(closeDb)

async function person(id = 'user-1'): Promise<string> {
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
  `
  return id
}

const read = (userId: string) => preferences(db(), userId)
const invalidTimeZone = (error: unknown) => error instanceof Refusal && error.code === 'invalid_time_zone'

test('someone who never settled anything is served the defaults, in the time zone of the instance', async () => {
  assert.deepEqual(await read(await person()), {
    reading: 'cash',
    rankingView: 'strip',
    language: null,
    timeZone: 'America/New_York',
  })
})

test('the settled reading survives, and settling again replaces it', async () => {
  const user = await person()

  await setReading(db(), user, 'accrual')
  assert.equal((await read(user)).reading, 'accrual')

  await setReading(db(), user, 'cash')
  assert.equal((await read(user)).reading, 'cash')
})

test('a preference belongs to the person who settled it', async () => {
  const settled = await person('settled')
  const untouched = await person('untouched')
  const defaults = await read(untouched)

  await setReading(db(), settled, 'accrual')
  await setRankingView(db(), settled, 'bars')
  await setLanguage(db(), settled, 'en')
  await setTimeZone(db(), settled, 'Pacific/Auckland')

  assert.deepEqual(await read(settled), {
    reading: 'accrual',
    rankingView: 'bars',
    language: 'en',
    timeZone: 'Pacific/Auckland',
  })
  assert.deepEqual(await read(untouched), defaults)
})

test('the ranking opens as a strip until someone settles otherwise', async () => {
  const user = await person()

  assert.equal((await read(user)).rankingView, 'strip')
  await setRankingView(db(), user, 'bars')
  assert.equal((await read(user)).rankingView, 'bars')
})

test('settling one preference leaves the others as they were', async () => {
  const user = await person()
  await setReading(db(), user, 'accrual')
  await setRankingView(db(), user, 'bars')
  await setLanguage(db(), user, 'fr')
  await setTimeZone(db(), user, 'Europe/Madrid')

  await setReading(db(), user, 'cash')

  assert.deepEqual(await read(user), {
    reading: 'cash',
    rankingView: 'bars',
    language: 'fr',
    timeZone: 'Europe/Madrid',
  })
})

test('the language follows the browser until someone chooses, and can be handed back', async () => {
  const user = await person()

  const defaults = await read(user)
  assert.equal(defaults.language, null)
  // The first preference settled creates the row: the others still read as their defaults.
  await setLanguage(db(), user, 'en')
  assert.deepEqual(await read(user), { ...defaults, language: 'en' })
  await setLanguage(db(), user, null)
  assert.equal((await read(user)).language, null)
})

test('a time zone is kept under its canonical name', async () => {
  const user = await person()

  for (const [entered, kept] of [
    ['Europe/Madrid', 'Europe/Madrid'],
    ['UTC', 'UTC'],
    ['europe/paris', 'Europe/Paris'],
  ] as const) {
    await setTimeZone(db(), user, entered)
    assert.equal((await read(user)).timeZone, kept)
  }
})

test('what is not a time zone is refused, and the one settled before stays', async () => {
  const user = await person()
  await setTimeZone(db(), user, 'Europe/Madrid')

  for (const entered of ['Mars/Olympus', 'UTC+2', '+01:00', '']) {
    await assert.rejects(setTimeZone(db(), user, entered), invalidTimeZone, entered)
    assert.equal((await read(user)).timeZone, 'Europe/Madrid')
  }
})

test('without a time zone of their own, a person follows the one of the instance', async () => {
  const user = await person()
  await setReading(db(), user, 'accrual')
  assert.equal((await read(user)).timeZone, 'America/New_York')

  process.env.DEFAULT_TIME_ZONE = 'Asia/Tokyo'
  assert.equal((await read(user)).timeZone, 'Asia/Tokyo')
})
