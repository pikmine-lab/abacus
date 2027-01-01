import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { addDays, type CalendarDate } from '@abacus/kernel'
import { closeDb, db } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { balancesOn } from './balance.ts'
import { recordCashEntry } from './cash.ts'
import { contributionSeries, contributionsOn } from './contributions.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'contributions-owner'
const STRANGER = 'contributions-stranger'
const MISSING = '00000000-0000-4000-8000-000000000000'
/** Later than any day one can declare: everything declared counts. */
const EVER = '9999-12-31'
const on = (day: string) => day as CalendarDate

async function emptyLedger(): Promise<void> {
  for (const table of ['movement', 'cash_entry', 'card', 'account', 'actor'])
    await db()`delete from ${db()(`ledger.${table}`)} where user_id in (${OWNER}, ${STRANGER})`
}

const emptyUsers = () => db()`delete from auth_user where id in (${OWNER}, ${STRANGER})`

/** An account of someone else, which every read below also asks for: nothing of it ever shows. */
let theirs: string

before(async () => {
  await emptyLedger()
  await emptyUsers()
  for (const id of [OWNER, STRANGER])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
})
beforeEach(async () => {
  await emptyLedger()
  theirs = await broker('Theirs', { openingBalance: '7000', openedOn: '2026-01-01' }, STRANGER)
  await move('2026-01-02', '900', { to: theirs }, STRANGER)
  await inside(theirs, '2026-01-02', '-80', STRANGER)
})
after(async () => {
  await emptyLedger()
  await emptyUsers()
  await closeDb()
})

async function broker(
  name: string,
  opened: { openingBalance?: string; openedOn?: string } = {},
  userId = OWNER,
): Promise<string> {
  const [account] = await db()<[{ id: string }]>`
    insert into ledger.account (user_id, name, behavior, opening_balance, opened_on)
    values (${userId}, ${name}, 'investment', ${opened.openingBalance ?? '0'}, ${opened.openedOn ?? null})
    returning id
  `
  return account.id
}

interface Ends {
  from?: string
  to?: string
  ghost?: boolean
  cardId?: string
  statementId?: string
}

/** A movement; the side that is not given is an actor. */
async function move(day: string, amount: string, ends: Ends, userId = OWNER): Promise<void> {
  const { from, to, ghost = false, cardId = null, statementId = null } = ends
  const [actor] = await db()<[{ id: string }]>`
    insert into ledger.actor (user_id, name) values (${userId}, ${crypto.randomUUID()}) returning id
  `
  await db()`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, source_actor_id,
                                 target_account_id, target_actor_id, ghost, card_id, card_statement_id, purchased_on)
    values (${userId}, ${day}, ${amount}, ${from ?? null}, ${from ? null : actor.id},
            ${to ?? null}, ${to ? null : actor.id}, ${ghost}, ${cardId}, ${statementId}, ${statementId ? day : null})
  `
}

const inside = (accountId: string, day: string, amount: string, userId = OWNER) =>
  recordCashEntry(db(), userId, { accountId, happenedOn: on(day), amount })

/** What was put into each of these accounts, in the order asked for; that of someone else is never given. */
async function contributed(day: string, ...accountIds: string[]): Promise<(string | undefined)[]> {
  const read = await contributionsOn(db(), OWNER, on(day), [...accountIds, theirs])
  assert.equal(read.has(theirs), false)
  return accountIds.map((id) => read.get(id))
}

/** `[day, balance, contributed]` for each day, the account of someone else asked for and left out. */
async function series(from: string, to: string, ...accountIds: string[]): Promise<string[][]> {
  const points = await contributionSeries(db(), OWNER, { from: on(from), to: on(to) }, [
    ...accountIds,
    theirs,
  ])
  return points.map((point) => [point.day, point.balance, point.contributed])
}

test('what came from outside is put in, what an operation moved inside is not', async () => {
  const pea = await broker('PEA', { openingBalance: '1000', openedOn: '2026-01-10' })
  const checking = await broker('Checking')
  await move('2026-01-12', '300', { from: checking, to: pea })
  await inside(pea, '2026-01-13', '-1200.55')
  await inside(pea, '2026-01-14', '12')
  await move('2026-01-15', '50.10', { from: pea, to: checking })

  // The opening is money put in, on its day: never a gain.
  assert.deepEqual(await contributed('2026-01-09', pea), ['0.00'])
  assert.deepEqual(await contributed('2026-01-10', pea), ['1000.00'])
  assert.deepEqual(await contributed('2026-01-14', pea), ['1300.00'])
  assert.deepEqual(await contributed('2026-01-15', pea), ['1249.90'])
  assert.deepEqual(await series('2026-01-09', '2026-01-15', pea), [
    ['2026-01-09', '0.00', '0.00'],
    ['2026-01-10', '1000.00', '1000.00'],
    ['2026-01-11', '1000.00', '1000.00'],
    ['2026-01-12', '1300.00', '1300.00'],
    ['2026-01-13', '99.45', '1300.00'],
    ['2026-01-14', '111.45', '1300.00'],
    ['2026-01-15', '61.35', '1249.90'],
  ])
})

test('a transfer dated later is put in on its day, and the last day there is counts them all', async () => {
  const pea = await broker('PEA')
  await move('2026-03-01', '100', { to: pea })
  await move('2026-03-10', '500', { to: pea })

  assert.deepEqual(await contributed('2026-03-09', pea), ['100.00'])
  assert.deepEqual(await contributed('2026-03-10', pea), ['600.00'])
  assert.deepEqual(await contributed(EVER, pea), ['600.00'])
  assert.deepEqual(await series('2026-03-09', '2026-03-10', pea), [
    ['2026-03-09', '100.00', '100.00'],
    ['2026-03-10', '600.00', '600.00'],
  ])
})

test('a deferred purchase takes money out on the day of its statement, and none before it has one', async () => {
  const account = await broker('Old checking', { openingBalance: '100', openedOn: '2026-01-01' })
  const [card] = await db()<[{ id: string }]>`
    insert into ledger.card (user_id, name, account_id, expiry_month, debit_mode,
                             statement_day, statement_shift, debit_day, debit_shift)
    values (${OWNER}, 'Blue', ${account}, '2030-01-01', 'deferred', 31, 'none', 4, 'none') returning id
  `
  const [statement] = await db()<[{ id: string }]>`
    insert into ledger.card_statement (card_id, cut_off_on, due_on)
    values (${card.id}, '2026-01-31', '2026-02-04') returning id
  `
  await move('2026-02-04', '30', { from: account, cardId: card.id, statementId: statement.id })

  assert.deepEqual(await contributed(EVER, account), ['100.00'])
  assert.deepEqual(await series('2026-02-04', '2026-02-04', account), [['2026-02-04', '100.00', '100.00']])
  await db()`update ledger.card_statement set debited_on = '2026-02-04' where id = ${statement.id}`
  assert.deepEqual(await contributed('2026-02-03', account), ['100.00'])
  assert.deepEqual(await contributed('2026-02-04', account), ['70.00'])
  assert.deepEqual(await series('2026-02-03', '2026-02-04', account), [
    ['2026-02-03', '100.00', '100.00'],
    ['2026-02-04', '70.00', '70.00'],
  ])
})

test('a closed account keeps what was put into it, in the series too', async () => {
  const closed = await broker('Closed', { openingBalance: '20', openedOn: '2026-01-01' })
  await inside(closed, '2026-01-02', '-5')
  await db()`update ledger.account set closed_on = '2026-02-01' where id = ${closed}`

  assert.deepEqual(await contributed('2026-03-01', closed), ['20.00'])
  assert.deepEqual(await series('2026-03-01', '2026-03-01', closed), [['2026-03-01', '15.00', '20.00']])
})

test('between two of the accounts read, a transfer moves each and not the two together', async () => {
  const pea = await broker('PEA', { openingBalance: '500', openedOn: '2026-01-01' })
  const cto = await broker('CTO')
  await move('2026-01-05', '200', { from: pea, to: cto })

  assert.deepEqual(await contributed('2026-01-05', cto, pea), ['200.00', '300.00'])
  assert.deepEqual(await series('2026-01-05', '2026-01-05', pea, cto), [['2026-01-05', '500.00', '500.00']])
  assert.deepEqual(await series('2026-01-05', '2026-01-05', cto), [['2026-01-05', '200.00', '200.00']])
})

test('a ghost movement is money put in like any other, one from an account to itself puts nothing in', async () => {
  const pea = await broker('PEA')
  await move('2026-01-05', '40', { to: pea, ghost: true })
  await move('2026-01-05', '25', { from: pea, to: pea })
  assert.deepEqual(await contributed('2026-01-05', pea), ['40.00'])
  assert.deepEqual(await series('2026-01-05', '2026-01-05', pea), [['2026-01-05', '40.00', '40.00']])
})

test('an account that holds nothing has nothing put in, one that is missing or not theirs is left out', async () => {
  const empty = await broker('Empty')
  const read = await contributionsOn(db(), OWNER, on(EVER), [empty, MISSING, theirs])
  assert.deepEqual([...read], [[empty, '0.00']])
  assert.deepEqual([...(await contributionsOn(db(), OWNER, on(EVER), []))], [])
  // The same account is someone's: they do read it.
  assert.deepEqual(
    [...(await contributionsOn(db(), STRANGER, on(EVER), [theirs, empty]))],
    [[theirs, '7900.00']],
  )
})

test('a series has one point per day, what came before it in the first one, and no day when it ends before it starts', async () => {
  const pea = await broker('PEA', { openingBalance: '10', openedOn: '2025-01-01' })
  await move('2025-06-01', '5', { to: pea })
  await inside(pea, '2025-07-01', '-3')

  assert.deepEqual(await series('2026-02-28', '2026-03-01', pea), [
    ['2026-02-28', '12.00', '15.00'],
    ['2026-03-01', '12.00', '15.00'],
  ])
  assert.deepEqual(await series('2026-03-02', '2026-03-01', pea), [])
  // No account of theirs: each day is there, and holds nothing.
  assert.deepEqual(await series('2026-03-01', '2026-03-01'), [['2026-03-01', '0.00', '0.00']])
})

/** What `run` sends to the database, the driver's own type lookup aside. */
async function queriesOf(run: () => Promise<unknown>): Promise<number> {
  const { options } = db()
  const { debug } = options
  let sent = 0
  options.debug = (_connection, query) => {
    if (!query.includes('pg_catalog.pg_type')) sent += 1
  }
  try {
    await run()
    return sent
  } finally {
    options.debug = debug
  }
}

test('a series says of each day what the balance and the contributions of that day say, in one query each', async () => {
  const accounts: string[] = []
  const cents = (texts: Iterable<string>) =>
    [...texts].reduce((total, text) => total + Math.round(Number(text) * 100), 0)
  const grow = async (size: number) => {
    for (let i = 0; i < size; i++) {
      const n = accounts.length
      const account = await broker(`Broker ${n}`, { openingBalance: `${n}.37`, openedOn: '2026-05-03' })
      const day = addDays(on('2026-04-28'), n % 9)
      const [from] = accounts.slice(-1)
      await move(day, `${10 + n}.01`, { ...(from && { from }), to: account })
      await inside(account, addDays(day, 1), `-${n + 1}.5`)
      accounts.push(account)
    }
  }
  const window = { from: on('2026-05-01'), to: on('2026-05-06') }
  for (const size of [2, 18]) {
    await grow(size)
    const asked = [...accounts, theirs]
    const points = await contributionSeries(db(), OWNER, window, asked)
    assert.equal(points.length, 6)
    for (const { day, balance, contributed } of points) {
      assert.equal(cents([balance]), cents((await balancesOn(db(), OWNER, day, asked)).values()), day)
      assert.equal(
        cents([contributed]),
        cents((await contributionsOn(db(), OWNER, day, asked)).values()),
        day,
      )
    }
    assert.equal(await queriesOf(() => contributionSeries(db(), OWNER, window, asked)), 1)
    assert.equal(await queriesOf(() => contributionsOn(db(), OWNER, window.to, asked)), 1)
  }
})
