import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  balanceChecks,
  contextFor,
  createAccount,
  Refusal,
  type RefusalCode,
  recordBalanceCheck,
  setTimeZone,
} from '../index.ts'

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
afterEach(() => mock.timers.reset())
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const eur = (amount: string) => ({ amount, currency: 'EUR' })

/** The first person, and an account they opened on 1000 euros. */
async function opened() {
  const me = await contextFor('first')
  const { id: accountId } = await createAccount(me, {
    name: 'Checking',
    behavior: 'payment',
    openingBalance: '1000',
    openedOn: '2026-01-01',
  })
  return { me, accountId }
}

test('a check says what the bank showed, what the books said and what lies between', async () => {
  const { me, accountId } = await opened()
  const check = await recordBalanceCheck(me, {
    accountId,
    declaredBalance: '-50.105',
    checkedOn: '2026-03-31',
    note: 'read on the phone',
  })
  assert.deepEqual(check, {
    id: check.id,
    accountId,
    checkedOn: '2026-03-31',
    declaredBalance: eur('-50.11'),
    computedBalance: eur('1000.00'),
    gap: eur('-1050.11'),
    openGap: eur('-1050.11'),
    note: 'read on the phone',
    adjustmentId: null,
  })
  assert.deepEqual(await balanceChecks(me, {}), { checks: [check], next: null })
})

test('a check recorded without a day is dated on the day of the person', async () => {
  const { accountId } = await opened()
  // November 1st in Auckland, still October 31st in New York.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  await setTimeZone(await contextFor('first'), { timeZone: 'Pacific/Auckland' })
  const { checkedOn, note } = await recordBalanceCheck(await contextFor('first'), {
    accountId,
    declaredBalance: '1000',
  })
  assert.deepEqual([checkedOn, note], ['2026-11-01', null])
})

test('a check that cannot be read is refused with its reason, and nothing is recorded', async () => {
  const { me, accountId } = await opened()
  const input = { accountId, declaredBalance: '1000' }
  const refused = (over: object, code: RefusalCode) =>
    assert.rejects(recordBalanceCheck(me, { ...input, ...over }), refusal(code), JSON.stringify(over))
  await refused({ checkedOn: '2026-02-31' }, 'bad_day')
  await refused({ declaredBalance: 'some' }, 'invalid_input')
  await refused({ declaredBalance: '9999999999.999' }, 'invalid_input')
  await refused({ note: 'x'.repeat(501) }, 'note_too_long')
  await refused({ accountId: '00000000-0000-4000-8000-000000000000' }, 'account_not_found')
  assert.deepEqual(await balanceChecks(me, {}), { checks: [], next: null })
})
