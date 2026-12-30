import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  balanceChecks,
  type Context,
  contextFor,
  createAccount,
  Refusal,
  type RefusalCode,
} from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let me: Context
let checking: string
let savings: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  me = await contextFor('first')
  checking = (await createAccount(me, { name: 'Checking', behavior: 'payment' })).id
  savings = (await createAccount(me, { name: 'Savings', behavior: 'savings' })).id
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

/** One check a day on an account, the first on January 1st 2026. */
const checked = async (accountId: string, from: number, to: number) => {
  await db()`
    insert into ledger.balance_check (user_id, account_id, checked_on, declared_balance, computed_balance)
    select 'first', ${accountId}, date '2025-12-31' + n, n, 0 from generate_series(${from}::int, ${to}::int) n
  `
}
/** The balance each check declared, which is its rank here. */
const ranks = ({ checks }: Awaited<ReturnType<typeof balanceChecks>>) =>
  checks.map(({ declaredBalance }) => Number(declaredBalance.amount))
const down = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i)

test('the checks of an account come a hundred at a time, most recent first', async () => {
  await checked(checking, 1, 101)
  await checked(savings, 1, 1)
  const first = await balanceChecks(me, { accountId: checking })
  assert.deepEqual(ranks(first), down(101, 2))
  const last = await balanceChecks(me, { accountId: checking, after: first.next ?? assert.fail('no next') })
  assert.deepEqual([ranks(last), last.next], [[1], null])
})

test('without an account, those of every one, as many as asked for', async () => {
  await checked(checking, 1, 2)
  await checked(savings, 3, 4)
  const first = await balanceChecks(me, { limit: 3 })
  assert.deepEqual(ranks(first), [4, 3, 2])
  const last = await balanceChecks(me, { limit: 3, after: first.next ?? assert.fail('no next') })
  assert.deepEqual([ranks(last), last.next], [[1], null])
})

test('a page that nothing gave and a size out of bounds are refused', async () => {
  for (const input of [{ after: 'yesterday' }, { after: 'x'.repeat(65) }, { limit: 0 }, { limit: 201 }])
    await assert.rejects(balanceChecks(me, input), refusal('invalid_input'), JSON.stringify(input))
})

test('the checks are read in the same number of queries however many there are', async () => {
  await assertSameQueryCount(
    () => balanceChecks(me, { accountId: checking }),
    (from, to) => checked(checking, from, to),
  )
})
