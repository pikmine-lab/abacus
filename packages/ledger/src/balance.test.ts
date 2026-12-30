import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  balanceOf,
  balanceSeries,
  balancesOn,
  defaultWindow,
  firstDeclaredDay,
  listAccounts,
} from './balance.ts'
import { recordCashEntry } from './cash.ts'
import type { AccountBehavior } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'balance-owner'
const STRANGER = 'balance-stranger'
const MISSING = '00000000-0000-4000-8000-000000000000'
const on = (day: string) => day as CalendarDate

async function emptyLedger(): Promise<void> {
  for (const table of ['movement', 'cash_entry', 'card', 'account', 'actor'])
    await db()`delete from ${db()(`ledger.${table}`)} where user_id in (${OWNER}, ${STRANGER})`
}

const emptyUsers = () => db()`delete from auth_user where id in (${OWNER}, ${STRANGER})`

before(async () => {
  await emptyLedger()
  await emptyUsers()
  for (const id of [OWNER, STRANGER])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
})
beforeEach(emptyLedger)
after(async () => {
  await emptyLedger()
  await emptyUsers()
  await closeDb()
})

interface Opened {
  behavior?: AccountBehavior
  openingBalance?: string
  openedOn?: CalendarDate
}

async function accountNamed(name: string, opened: Opened = {}, userId = OWNER): Promise<string> {
  const [account] = await db()<[{ id: string }]>`
    insert into ledger.account (user_id, name, behavior, opening_balance, opened_on)
    values (${userId}, ${name}, ${opened.behavior ?? 'payment'},
            ${opened.openingBalance ?? '0'}, ${opened.openedOn ?? null})
    returning id
  `
  return account.id
}

interface Moved {
  from?: string
  to?: string
  ghost?: boolean
  cardId?: string
  statementId?: string
}

/** A movement; the side that is not given is an actor. Gives its id. */
async function move(day: string, amount: string, { from, to, ...rest }: Moved): Promise<string> {
  const [actor] = await db()<[{ id: string }]>`
    insert into ledger.actor (user_id, name) values (${OWNER}, ${crypto.randomUUID()}) returning id
  `
  const [movement] = await db()<[{ id: string }]>`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, source_actor_id,
                                 target_account_id, target_actor_id, ghost, card_id, card_statement_id, purchased_on)
    values (${OWNER}, ${day}, ${amount}, ${from ?? null}, ${from ? null : actor.id},
            ${to ?? null}, ${to ? null : actor.id}, ${rest.ghost ?? false},
            ${rest.cardId ?? null}, ${rest.statementId ?? null}, ${rest.statementId ? day : null})
    returning id
  `
  return movement.id
}

/** The four reads of one balance, which can only agree. */
async function balancesRead(accountId: string, day: string): Promise<string[]> {
  const listed = (await listAccounts(db(), OWNER, on(day))).find((a) => a.id === accountId)
  const [point] = await balanceSeries(db(), OWNER, { from: on(day), to: on(day) }, accountId)
  return [
    await balanceOf(db(), OWNER, accountId, on(day)),
    (await balancesOn(db(), OWNER, on(day), [accountId])).get(accountId) ?? assert.fail('no balance'),
    listed?.balance ?? assert.fail('not listed'),
    point?.balance ?? assert.fail('no point'),
  ]
}

async function assertBalance(accountId: string, day: string, balance: string): Promise<void> {
  assert.deepEqual(await balancesRead(accountId, day), [balance, balance, balance, balance], day)
}

test('computes account balances from movements', async () => {
  const checking = await accountNamed('Checking')
  const savings = await accountNamed('Savings', { behavior: 'savings' })
  await move('2026-01-01', '2000', { to: checking })
  await move('2026-01-02', '500', { from: checking, to: savings })
  await move('2026-01-03', '49.99', { from: checking })

  const byName = Object.fromEntries(
    (await listAccounts(db(), OWNER, on('2026-01-03'))).map((a) => [a.name, a.balance]),
  )
  assert.equal(byName.Checking, '1450.01')
  assert.equal(byName.Savings, '500.00')
})

test('a list, a check and a curve read the same balance, whatever moved the money', async () => {
  const checking = await accountNamed('Checking', { openingBalance: '1000', openedOn: on('2026-01-10') })
  const broker = await accountNamed('Broker', { behavior: 'investment' })
  await move('2026-01-12', '300', { from: checking, to: broker })
  await move('2026-01-13', '40.10', { from: checking, ghost: true })
  await move('2026-01-20', '7', { from: checking })
  await recordCashEntry(db(), OWNER, { accountId: broker, happenedOn: on('2026-01-14'), amount: '-250.55' })
  await recordCashEntry(db(), OWNER, { accountId: broker, happenedOn: on('2026-01-16'), amount: '12' })

  await assertBalance(checking, '2026-01-09', '0.00')
  await assertBalance(checking, '2026-01-10', '1000.00')
  await assertBalance(checking, '2026-01-12', '700.00')
  await assertBalance(checking, '2026-01-13', '659.90')
  await assertBalance(checking, '2026-01-19', '659.90')
  await assertBalance(checking, '2026-01-20', '652.90')
  await assertBalance(broker, '2026-01-12', '300.00')
  await assertBalance(broker, '2026-01-14', '49.45')
  await assertBalance(broker, '2026-01-16', '61.45')
})

test('a deferred purchase is in no balance until its statement has a debit day', async () => {
  const checking = await accountNamed('Checking', { openingBalance: '100', openedOn: on('2026-01-01') })
  const [card] = await db()<[{ id: string }]>`
    insert into ledger.card (user_id, name, account_id, expiry_month, debit_mode,
                             statement_day, statement_shift, debit_day, debit_shift)
    values (${OWNER}, 'Blue', ${checking}, '2030-01-01', 'deferred', 31, 'none', 4, 'none') returning id
  `
  const [statement] = await db()<[{ id: string }]>`
    insert into ledger.card_statement (card_id, cut_off_on, due_on)
    values (${card.id}, '2026-01-31', '2026-02-04') returning id
  `
  await move('2026-02-04', '30', { from: checking, cardId: card.id, statementId: statement.id })

  await assertBalance(checking, '2026-02-10', '100.00')
  await db()`update ledger.card_statement set debited_on = '2026-02-04' where id = ${statement.id}`
  await assertBalance(checking, '2026-02-03', '100.00')
  await assertBalance(checking, '2026-02-10', '70.00')
})

test('an opening dated tomorrow counts tomorrow, not today', async () => {
  const account = await accountNamed('Checking', { openingBalance: '500', openedOn: on('2026-03-11') })
  await assertBalance(account, '2026-03-10', '0.00')
  await assertBalance(account, '2026-03-11', '500.00')
})

test('a closed account keeps its balance and its place in the list, and leaves the curve', async () => {
  const account = await accountNamed('Old', { openingBalance: '20', openedOn: on('2026-01-01') })
  await db()`update ledger.account set closed_on = '2026-02-01' where id = ${account}`
  const day = on('2026-03-01')

  assert.equal(await balanceOf(db(), OWNER, account, day), '20.00')
  assert.deepEqual([...(await balancesOn(db(), OWNER, day, [account]))], [[account, '20.00']])
  assert.deepEqual(
    (await listAccounts(db(), OWNER, day)).map(({ closedOn, balance }) => [closedOn, balance]),
    [['2026-02-01', '20.00']],
  )
  assert.equal((await balanceSeries(db(), OWNER, { from: day, to: day })).length, 0)
  assert.equal((await balanceSeries(db(), OWNER, { from: day, to: day }, account)).length, 0)
})

test('a balance can leave one movement out', async () => {
  const account = await accountNamed('Checking')
  await move('2026-01-02', '10', { to: account })
  const adjustment = await move('2026-01-02', '3', { to: account })
  assert.equal(await balanceOf(db(), OWNER, account, on('2026-01-02')), '13.00')
  assert.equal(await balanceOf(db(), OWNER, account, on('2026-01-02'), adjustment), '10.00')
})

test('balance series runs the daily cumulative sum per account', async () => {
  const checking = await accountNamed('Checking')
  const savings = await accountNamed('Savings', { behavior: 'savings' })
  await move('2026-05-02', '1000', { to: checking })
  await move('2026-05-04', '300', { from: checking, to: savings })

  const rows = await balanceSeries(db(), OWNER, { from: on('2026-05-01'), to: on('2026-05-05') })
  const at = (day: string, accountId: string) =>
    rows.find((r) => r.day === day && r.accountId === accountId)?.balance

  assert.equal(rows.length, 10) // 5 days x 2 accounts
  assert.equal(at('2026-05-01', checking), '0.00')
  assert.equal(at('2026-05-02', checking), '1000.00')
  assert.equal(at('2026-05-03', savings), '0.00')
  assert.equal(at('2026-05-04', checking), '700.00')
  assert.equal(at('2026-05-05', savings), '300.00')
})

test('balance series of one account leaves the other accounts out', async () => {
  const checking = await accountNamed('Checking')
  const savings = await accountNamed('Savings', { behavior: 'savings' })
  await move('2026-05-02', '300', { from: checking, to: savings })

  const rows = await balanceSeries(db(), OWNER, { from: on('2026-05-01'), to: on('2026-05-02') }, savings)
  assert.deepEqual(
    rows.map((r) => [r.day, r.accountId, r.balance]),
    [
      ['2026-05-01', savings, '0.00'],
      ['2026-05-02', savings, '300.00'],
    ],
  )
})

test('the opening holds from its day, in the series as in a check', async () => {
  const account = await accountNamed('Livret', {
    behavior: 'savings',
    openingBalance: '500',
    openedOn: on('2026-03-10'),
  })

  // A check dated before the account opened compares against nothing.
  assert.equal(await balanceOf(db(), OWNER, account, on('2026-03-09')), '0.00')

  const series = await balanceSeries(db(), OWNER, { from: on('2026-03-09'), to: on('2026-03-11') })
  assert.deepEqual(
    series.map((p) => [p.day, p.balance]),
    [
      ['2026-03-09', '0.00'],
      ['2026-03-10', '500.00'],
      ['2026-03-11', '500.00'],
    ],
  )

  // The history reaches back to that day, so the plateau is drawn instead of
  // starting at the first movement.
  assert.equal(await firstDeclaredDay(db(), OWNER), '2026-03-10')
})

test('the first declared day is null until something is declared', async () => {
  assert.equal(await firstDeclaredDay(db(), OWNER), null)
  const account = await accountNamed('Checking')
  await move('2026-02-14', '12', { from: account })
  assert.equal(await firstDeclaredDay(db(), OWNER), '2026-02-14')
})

test('the default window is the month of the day, from the first declared day when it is later', async () => {
  const window = (day: string) => defaultWindow(db(), OWNER, on(day))
  assert.deepEqual(await window('2028-02-10'), { from: '2028-02-29', to: '2028-02-29' })

  const account = await accountNamed('Checking')
  await move('2026-02-14', '12', { from: account })
  assert.deepEqual(await window('2026-02-20'), { from: '2026-02-14', to: '2026-02-28' })
  assert.deepEqual(await window('2026-03-20'), { from: '2026-03-01', to: '2026-03-31' })
  // The history starts after this month: no day.
  const { from, to } = await window('2026-01-20')
  assert.deepEqual([from, to], ['2026-02-14', '2026-01-31'])
  assert.equal((await balanceSeries(db(), OWNER, { from, to })).length, 0)
})

test('account_not_found: nobody reads the balance of someone else', async () => {
  const theirs = await accountNamed('Theirs', { openingBalance: '9', openedOn: on('2026-01-01') }, STRANGER)
  const day = on('2026-02-01')
  for (const id of [theirs, MISSING])
    await assert.rejects(
      balanceOf(db(), OWNER, id, day),
      (e) => e instanceof Refusal && e.code === 'account_not_found',
    )
  assert.equal((await balancesOn(db(), OWNER, day, [theirs, MISSING])).size, 0)
  assert.equal((await listAccounts(db(), OWNER, day)).length, 0)
  assert.equal((await balanceSeries(db(), OWNER, { from: day, to: day }, theirs)).length, 0)
})
