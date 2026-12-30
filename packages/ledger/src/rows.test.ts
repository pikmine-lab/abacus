import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { closeDb, db, type Executor, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { accountOf, actorOf, cardOf, categoryOf } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'rows-owner'
const STRANGER = 'rows-stranger'

async function empty(): Promise<void> {
  await db()`delete from ledger.card where user_id = ${OWNER}`
  await db()`delete from ledger.account where user_id = ${OWNER}`
  await db()`delete from ledger.actor where user_id = ${OWNER}`
  await db()`delete from ledger.category where user_id = ${OWNER}`
  await db()`delete from auth_user where id in (${OWNER}, ${STRANGER})`
}

/** Creates a row the way packages/core does, and gives its id. */
const idOf = async (rows: Promise<{ id: string }[]>) => (await rows)[0]?.id ?? assert.fail('no row')

const ids = { account: '', actor: '', category: '', card: '' }

before(async () => {
  await empty()
  for (const id of [OWNER, STRANGER])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  ids.account = await idOf(db()`
    insert into ledger.account (user_id, name, institution, behavior, opening_balance, opened_on)
    values (${OWNER}, 'Joint', 'Acme Bank', 'payment', -12.5, '2026-01-31') returning id
  `)
  ids.actor = await idOf(db()`
    insert into ledger.actor (user_id, name, note) values (${OWNER}, 'Bakery', 'corner shop') returning id
  `)
  ids.category = await idOf(db()`
    insert into ledger.category (user_id, name, group_label) values (${OWNER}, 'Bread', 'Food') returning id
  `)
  ids.card = await idOf(db()`
    insert into ledger.card (user_id, name, account_id, expiry_month, debit_mode,
                             statement_day, statement_shift, debit_day, debit_shift)
    values (${OWNER}, 'Blue', ${ids.account}, '2028-04-01', 'deferred', 31, 'none', 4, 'next') returning id
  `)
})
after(async () => {
  await empty()
  await closeDb()
})

test('an account, an actor, a category and a card are read by their id, days and amounts as texts', async () => {
  assert.deepEqual(await accountOf(db(), OWNER, ids.account), {
    id: ids.account,
    userId: OWNER,
    name: 'Joint',
    institution: 'Acme Bank',
    behavior: 'payment',
    currency: 'EUR',
    openingBalance: '-12.50',
    openedOn: '2026-01-31',
    closedOn: null,
  })
  // Neither the activity nor the invoicing rates of an actor: they belong to other modules.
  assert.deepEqual(await actorOf(db(), OWNER, ids.actor), {
    id: ids.actor,
    userId: OWNER,
    name: 'Bakery',
    note: 'corner shop',
  })
  assert.deepEqual(await categoryOf(db(), OWNER, ids.category), {
    id: ids.category,
    userId: OWNER,
    name: 'Bread',
    groupLabel: 'Food',
  })
  assert.deepEqual(await cardOf(db(), OWNER, ids.card), {
    id: ids.card,
    userId: OWNER,
    name: 'Blue',
    accountId: ids.account,
    expiryMonth: '2028-04-01',
    debitMode: 'deferred',
    statementDay: 31,
    statementShift: 'none',
    debitDay: 4,
    debitShift: 'next',
  })
})

const READERS: [string, (sql: Executor, userId: string, id: string) => Promise<unknown>, keyof typeof ids][] =
  [
    ['account_not_found', accountOf, 'account'],
    ['actor_not_found', actorOf, 'actor'],
    ['category_not_found', categoryOf, 'category'],
    ['card_not_found', cardOf, 'card'],
  ]

for (const [code, read, kind] of READERS)
  test(`${code}: what belongs to someone else is refused exactly like what does not exist`, async () => {
    const refusalOf = async (userId: string, id: string) => {
      try {
        await read(db(), userId, id)
      } catch (error) {
        assert.ok(error instanceof Refusal, String(error))
        return { code: error.code, message: error.message.replace(id, '<id>') }
      }
      return assert.fail('nothing was refused')
    }
    const missing = '00000000-0000-4000-8000-000000000000'
    const refused = await refusalOf(STRANGER, ids[kind])
    assert.equal(refused.code, code)
    assert.deepEqual(refused, await refusalOf(OWNER, missing))
  })
