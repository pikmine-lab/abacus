import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { balanceSeries } from './balance.ts'
import { recordCashEntry } from './cash.ts'
import { changeBetween } from './change.ts'
import type { AccountBehavior } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'change-owner'
const STRANGER = 'change-stranger'
const on = (day: string) => day as CalendarDate

async function emptyLedger(): Promise<void> {
  for (const table of ['movement', 'cash_entry', 'account', 'actor'])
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
  openedOn?: string
  closedOn?: string
}

async function accountNamed(name: string, opened: Opened = {}, userId = OWNER): Promise<string> {
  const [account] = await db()<[{ id: string }]>`
    insert into ledger.account (user_id, name, behavior, opening_balance, opened_on, closed_on)
    values (${userId}, ${name}, ${opened.behavior ?? 'payment'}, ${opened.openingBalance ?? '0'},
            ${opened.openedOn ?? null}, ${opened.closedOn ?? null})
    returning id
  `
  return account.id
}

/** A movement; the side that is not given is an actor. */
async function move(day: string, amount: string, { from, to }: { from?: string; to?: string }) {
  const [actor] = await db()<[{ id: string }]>`
    insert into ledger.actor (user_id, name) values (${OWNER}, ${crypto.randomUUID()}) returning id
  `
  await db()`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, source_actor_id,
                                 target_account_id, target_actor_id)
    values (${OWNER}, ${day}, ${amount}, ${from ?? null}, ${from ? null : actor.id},
            ${to ?? null}, ${to ? null : actor.id})
  `
}

const change = (from: string, to: string) => changeBetween(db(), OWNER, { from: on(from), to: on(to) })

/** The same change, read off the curves. */
async function drawn(from: string, to: string): Promise<string> {
  const points = await balanceSeries(db(), OWNER, { from: on(from), to: on(to) })
  const total = (day: string) =>
    points.filter((point) => point.day === day).reduce((sum, { balance }) => sum + Number(balance), 0)
  return (total(to) - total(from)).toFixed(2)
}

test('the money of a cash entry counts as if it had not left the account', async () => {
  const checking = await accountNamed('Checking', { openingBalance: '5000', openedOn: '2026-01-01' })
  const broker = await accountNamed('Broker', { behavior: 'investment' })
  await move('2026-01-10', '200', { to: checking })
  await move('2026-01-12', '3000', { from: checking, to: broker })
  assert.equal(await change('2026-01-01', '2026-01-31'), '200.00')

  const enter = (day: string, amount: string) =>
    recordCashEntry(db(), OWNER, { accountId: broker, happenedOn: on(day), amount })
  await enter('2026-01-13', '-3000')
  assert.equal(await change('2026-01-01', '2026-01-31'), '200.00')
  assert.equal(await drawn('2026-01-01', '2026-01-31'), '-2800.00')
  await enter('2026-01-20', '1200.55')
  assert.equal(await change('2026-01-01', '2026-01-31'), '200.00')
  assert.equal(await change('2026-01-13', '2026-01-31'), '0.00')
})

test('without a cash entry, it is what the curves gained: the first day is where it starts from', async () => {
  const checking = await accountNamed('Checking', { openingBalance: '1000', openedOn: '2026-01-05' })
  await accountNamed('Later', { openingBalance: '70', openedOn: '2026-01-20' })
  await move('2026-01-05', '10', { from: checking })
  await move('2026-01-06', '20.10', { from: checking })
  await move('2026-01-31', '3', { from: checking })
  await move('2026-02-01', '500', { from: checking })

  for (const [from, to, expected] of [
    ['2026-01-05', '2026-01-31', '46.90'],
    ['2026-01-05', '2026-01-06', '-20.10'],
    ['2026-01-04', '2026-01-05', '990.00'],
    ['2026-01-06', '2026-01-19', '0.00'],
    ['2026-01-19', '2026-01-20', '70.00'],
  ] as const) {
    assert.equal(await change(from, to), expected, `${from} to ${to}`)
    assert.equal(await drawn(from, to), expected, `${from} to ${to}, on the curves`)
  }
})

test('a closed account counts for nothing, and neither does what belongs to someone else', async () => {
  const checking = await accountNamed('Checking')
  const old = await accountNamed('Old', { closedOn: '2026-01-31' })
  await accountNamed('Theirs', { openingBalance: '900', openedOn: '2026-01-10' }, STRANGER)
  await move('2026-01-15', '40', { from: old, to: checking })
  await move('2026-01-16', '5', { to: old })
  assert.equal(await change('2026-01-01', '2026-01-31'), '40.00')
})
