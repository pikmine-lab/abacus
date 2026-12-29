import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { closeDb, db } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { contextFor, setTimeZone } from './index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const { DEFAULT_TIME_ZONE } = process.env

beforeEach(async () => {
  await db()`delete from identity.user_preference`
  await db()`delete from auth_user`
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('user-1', 'User', 'user-1@test.local', true)
  `
  process.env.DEFAULT_TIME_ZONE = 'America/New_York'
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
})
afterEach(() => {
  mock.timers.reset()
  if (DEFAULT_TIME_ZONE === undefined) delete process.env.DEFAULT_TIME_ZONE
  else process.env.DEFAULT_TIME_ZONE = DEFAULT_TIME_ZONE
})
after(closeDb)

test('a person who chose no time zone is on the day of the instance', async () => {
  assert.deepEqual(await contextFor('user-1'), {
    userId: 'user-1',
    timeZone: 'America/New_York',
    today: '2026-10-31',
  })
})

test('the current day is the one of the time zone the person settled', async () => {
  await setTimeZone(await contextFor('user-1'), { timeZone: 'Pacific/Auckland' })

  assert.deepEqual(await contextFor('user-1'), {
    userId: 'user-1',
    timeZone: 'Pacific/Auckland',
    today: '2026-11-01',
  })
})
