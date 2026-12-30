import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import * as ledger from '@abacus/ledger'
import { type CalendarDate, closeDb, db, inTransaction, parseCalendarDate } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { accounts, type Context, contextFor, createAccount } from '../index.ts'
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

const day = (raw: string): CalendarDate => parseCalendarDate(raw) ?? assert.fail(raw)
/** The first person on a chosen day: what is stale depends on it. */
const on = async (today: string): Promise<Context> => ({ ...(await contextFor('first')), today: day(today) })
const eur = (amount: string) => ({ amount, currency: 'EUR' })

const check = (accountId: string, declaredBalance: string, checkedOn: string) =>
  inTransaction((tx) =>
    ledger.recordBalanceCheck(tx, 'first', { accountId, declaredBalance, checkedOn: day(checkedOn) }),
  )

test('an account comes with its balance and its last check, whose gap closes once settled', async () => {
  const me = await on('2026-03-31')
  const { id, ...declared } = await createAccount(me, {
    name: 'Checking',
    behavior: 'payment',
    openingBalance: '100',
    openedOn: '2026-01-01',
  })
  await check(id, '100', '2026-02-01')
  const { id: checkId } = await check(id, '80', '2026-03-10')
  const listed = { id, ...declared, balance: eur('100.00'), stale: false }
  assert.deepEqual(await accounts(me, {}), [
    { ...listed, lastCheck: { checkedOn: '2026-03-10', openGap: eur('-20.00') } },
  ])

  await inTransaction(async (tx) => {
    const { actor } = await ledger.resolveActor(tx, 'first', { name: 'Unknown', create: true })
    await ledger.settleCheckGap(tx, 'first', checkId, { actorId: actor.id })
  })
  assert.deepEqual(await accounts(me, {}), [
    { ...listed, balance: eur('80.00'), lastCheck: { checkedOn: '2026-03-10', openGap: eur('0.00') } },
  ])
})

test('an account needs a check when it never had one, or not for more than 45 days', async () => {
  const me = await on('2026-03-01')
  await createAccount(me, { name: 'Never', behavior: 'payment' })
  const { id } = await createAccount(me, { name: 'Checked', behavior: 'payment' })
  await check(id, '0', '2026-03-01')
  const stale = async (today: string) =>
    Object.fromEntries((await accounts(await on(today), {})).map((account) => [account.name, account.stale]))
  assert.deepEqual(await stale('2026-04-15'), { Checked: false, Never: true })
  assert.deepEqual(await stale('2026-04-16'), { Checked: true, Never: true })
})

test('the accounts are read in the same number of queries however many there are', async () => {
  const me = await on('2026-03-01')
  await assertSameQueryCount(
    () => accounts(me, {}),
    async (from, to) => {
      await db()`
        with added as (
          insert into ledger.account (user_id, name, behavior)
          select 'first', 'Account ' || n, 'payment' from generate_series(${from}::int, ${to}::int) n
          returning id
        )
        insert into ledger.balance_check (user_id, account_id, checked_on, declared_balance, computed_balance)
        select 'first', id, '2026-02-01', 10, 0 from added
      `
    },
  )
})
