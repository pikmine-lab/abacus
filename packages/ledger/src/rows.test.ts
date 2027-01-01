import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, type Executor, inTransaction, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { closeAccount, createAccount, editAccount } from './accounts.ts'
import { recordCashEntry } from './cash.ts'
import { accountOf, actorOf, cardOf, categoryOf, holdAccounts } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'rows-owner'
const STRANGER = 'rows-stranger'
const MISSING = '00000000-0000-4000-8000-000000000000'

async function empty(): Promise<void> {
  await db()`delete from ledger.card where user_id = ${OWNER}`
  await db()`delete from ledger.cash_entry where user_id = ${OWNER}`
  await db()`delete from ledger.account where user_id in (${OWNER}, ${STRANGER})`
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
    const refused = await refusalOf(STRANGER, ids[kind])
    assert.equal(refused.code, code)
    assert.deepEqual(refused, await refusalOf(OWNER, MISSING))
  })

/* Accounts held for a gesture that writes on them. */

const accountNamed = async (name: string, userId = OWNER) =>
  (await createAccount(db(), userId, { name, behavior: 'investment' })).id

/** What became of a gesture: its refusal, or what it gave. */
const outcomeOf = <T>(gesture: Promise<T>): Promise<T | string> =>
  gesture.catch((error) => {
    if (error instanceof Refusal) return error.code
    throw error
  })

/** Waits until a connection to this database waits for a lock. */
async function oneWaits(): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<[{ waits: boolean }]>`
      select exists (
        select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
      ) as waits
    `
    if (row.waits) return
  }
  assert.fail('nothing waited')
}

/** Refused at once what another transaction keeps, rather than waiting for it. */
const atOnce = <T>(work: (tx: Executor) => Promise<T>) =>
  inTransaction(async (tx) => {
    await tx`set local lock_timeout = '100ms'`
    return await work(tx)
  })

test('accounts are held once each and given by ascending id, whatever the order and the case asked in', async () => {
  const [first, second] = [await accountNamed('Hold A'), await accountNamed('Hold B')].toSorted()
  const held = await holdAccounts(db(), OWNER, [second!, first!.toUpperCase(), second!])
  assert.deepEqual([...held], [await accountOf(db(), OWNER, first!), await accountOf(db(), OWNER, second!)])
  assert.deepEqual([...(await holdAccounts(db(), OWNER, []))], [])
})

test('account_not_found: an account of someone else is not held, in the words of one that does not exist', async () => {
  const mine = await accountNamed('Hold mine')
  const theirs = await accountNamed('Hold theirs', STRANGER)
  const refusalOf = async (read: Promise<unknown>) => {
    const error = await read.then(
      () => assert.fail('nothing was refused'),
      (e) => e,
    )
    assert.ok(error instanceof Refusal, String(error))
    return [error.code, error.message]
  }
  for (const id of [theirs, MISSING]) {
    const alone = await refusalOf(accountOf(db(), OWNER, id))
    assert.equal(alone[0], 'account_not_found')
    assert.deepEqual(await refusalOf(holdAccounts(db(), OWNER, [mine, id])), alone)
  }
  // The first one missing in the order asked for is the one named.
  assert.match((await refusalOf(holdAccounts(db(), OWNER, [theirs, MISSING])))[1]!, new RegExp(theirs))
  assert.match((await refusalOf(holdAccounts(db(), OWNER, [MISSING, theirs])))[1]!, new RegExp(MISSING))
})

test('a held account is taken by ascending id, so that two gestures never wait for each other', async () => {
  const [first, second] = [await accountNamed('Order A'), await accountNamed('Order B')].toSorted()
  let holding: Promise<unknown> = Promise.resolve()
  await inTransaction(async (tx) => {
    await editAccount(tx, OWNER, first!, {})
    holding = inTransaction((other) => holdAccounts(other, OWNER, [second!, first!]))
    holding.catch(() => {})
    await oneWaits()
    // It waits for the first one without having taken the second.
    await atOnce((other) => editAccount(other, OWNER, second!, {}))
  })
  await holding
})

test('an account that turns while an operation is being written waits for it, then is refused', async () => {
  const account = await accountNamed('Operated first')
  let turned: Promise<unknown> = Promise.resolve()
  await inTransaction(async (tx) => {
    await holdAccounts(tx, OWNER, [account])
    turned = outcomeOf(editAccount(db(), OWNER, account, { behavior: 'payment' }))
    turned.catch(() => {})
    await oneWaits()
    await recordCashEntry(tx, OWNER, {
      accountId: account,
      happenedOn: '2026-01-05' as CalendarDate,
      amount: '-12',
    })
  })
  assert.equal(await turned, 'account_has_operations')
  assert.equal((await accountOf(db(), OWNER, account)).behavior, 'investment')
})

test('an operation on an account that is turning waits for it, and finds it as it became', async () => {
  const account = await accountNamed('Turned first')
  let held: Promise<{ behavior: string }[]> = Promise.resolve([])
  await inTransaction(async (tx) => {
    await editAccount(tx, OWNER, account, { behavior: 'payment' })
    held = inTransaction((other) => holdAccounts(other, OWNER, [account]))
    held.catch(() => {})
    await oneWaits()
  })
  assert.deepEqual(
    (await held).map(({ behavior }) => behavior),
    ['payment'],
  )
})

test('a held account makes neither another operation, nor its closing, wait', async () => {
  const account = await accountNamed('Shared')
  await inTransaction(async (tx) => {
    await holdAccounts(tx, OWNER, [account])
    await atOnce(async (other) => {
      await holdAccounts(other, OWNER, [account])
      await recordCashEntry(other, OWNER, {
        accountId: account,
        happenedOn: '2026-01-05' as CalendarDate,
        amount: '3',
      })
      await closeAccount(other, OWNER, account, '2026-01-31' as CalendarDate)
    })
  })
  assert.equal((await accountOf(db(), OWNER, account)).closedOn, '2026-01-31')
})
