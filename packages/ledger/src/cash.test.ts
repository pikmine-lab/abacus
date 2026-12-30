import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { closeDb, db, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { type CashEntryInput, correctCashEntry, deleteCashEntry, recordCashEntry } from './cash.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'cash-owner'
const STRANGER = 'cash-stranger'
const MISSING = '00000000-0000-4000-8000-000000000000'

const emptyEntries = () => db()`delete from ledger.cash_entry where user_id in (${OWNER}, ${STRANGER})`

async function empty(): Promise<void> {
  await emptyEntries()
  await db()`delete from ledger.account where user_id in (${OWNER}, ${STRANGER})`
  await db()`delete from auth_user where id in (${OWNER}, ${STRANGER})`
}

const accounts = { broker: '', other: '', ofStranger: '' }

before(async () => {
  await empty()
  for (const id of [OWNER, STRANGER])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  const accountOf = async (userId: string, name: string) => {
    const [account] = await db()<[{ id: string }]>`
      insert into ledger.account (user_id, name, behavior) values (${userId}, ${name}, 'investment') returning id
    `
    return account.id
  }
  accounts.broker = await accountOf(OWNER, 'Broker')
  accounts.other = await accountOf(OWNER, 'Other broker')
  accounts.ofStranger = await accountOf(STRANGER, 'Broker')
})
beforeEach(emptyEntries)
after(async () => {
  await empty()
  await closeDb()
})

const entry = (over: Partial<CashEntryInput> = {}): CashEntryInput => ({
  accountId: accounts.broker,
  happenedOn: '2026-03-31' as CashEntryInput['happenedOn'],
  amount: '-12.34',
  ...over,
})

const stored = async () => [
  ...(await db()`
    select id, user_id, account_id, happened_on, amount from ledger.cash_entry
    where user_id in (${OWNER}, ${STRANGER}) order by amount
  `),
]

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('an entry is recorded, corrected as a whole, then deleted', async () => {
  const id = await recordCashEntry(db(), OWNER, entry())
  assert.deepEqual(await stored(), [{ id, userId: OWNER, ...entry() }])

  const corrected = entry({
    accountId: accounts.other,
    happenedOn: '2026-04-01' as CashEntryInput['happenedOn'],
    amount: '56.78',
  })
  await correctCashEntry(db(), OWNER, id, corrected)
  assert.deepEqual(await stored(), [{ id, userId: OWNER, ...corrected }])

  await deleteCashEntry(db(), OWNER, id)
  assert.deepEqual(await stored(), [])
})

test('an amount is kept to the cent, the half going away from zero', async () => {
  for (const amount of ['-10.005', '0.005', '9999999999.994'])
    await recordCashEntry(db(), OWNER, entry({ amount }))
  assert.deepEqual(
    (await stored()).map(({ amount }) => amount),
    ['-10.01', '0.01', '9999999999.99'],
  )
})

test('bad_amount: zero and what the column cannot hold are refused, once rounded', async () => {
  const id = await recordCashEntry(db(), OWNER, entry())
  for (const amount of ['0', '-0.004', '0.0049', '9999999999.995', '-9999999999.995']) {
    await assert.rejects(recordCashEntry(db(), OWNER, entry({ amount })), refusal('bad_amount'), amount)
    await assert.rejects(correctCashEntry(db(), OWNER, id, entry({ amount })), refusal('bad_amount'), amount)
  }
  assert.deepEqual(await stored(), [{ id, userId: OWNER, ...entry() }])
})

test('account_not_found: an entry only goes on an account of its owner', async () => {
  const id = await recordCashEntry(db(), OWNER, entry())
  for (const accountId of [accounts.ofStranger, MISSING]) {
    await assert.rejects(recordCashEntry(db(), OWNER, entry({ accountId })), refusal('account_not_found'))
    await assert.rejects(
      correctCashEntry(db(), OWNER, id, entry({ accountId })),
      refusal('account_not_found'),
    )
  }
  assert.deepEqual(await stored(), [{ id, userId: OWNER, ...entry() }])
})

test('the entry of someone else is neither corrected nor deleted', async () => {
  const id = await recordCashEntry(db(), OWNER, entry())
  const theirs = entry({ accountId: accounts.ofStranger, amount: '1' })
  await assert.rejects(correctCashEntry(db(), STRANGER, id, theirs), /No cash entry/)
  await assert.rejects(deleteCashEntry(db(), STRANGER, id), /No cash entry/)
  assert.deepEqual(await stored(), [{ id, userId: OWNER, ...entry() }])
})
