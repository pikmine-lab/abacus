import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { closeAccount, createAccount, editAccount, type NewAccount, reopenAccount } from './accounts.ts'
import { listAccounts } from './balance.ts'
import { recordCashEntry } from './cash.ts'
import { accountOf } from './rows.ts'
import type { AccountBehavior } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'accounts-owner'
const STRANGER = 'accounts-stranger'
const MISSING = '00000000-0000-4000-8000-000000000000'
const TODAY = '2026-06-15' as CalendarDate
const on = (day: string) => day as CalendarDate

async function emptyLedger(): Promise<void> {
  await db()`delete from ledger.cash_entry where user_id in (${OWNER}, ${STRANGER})`
  await db()`delete from ledger.account where user_id in (${OWNER}, ${STRANGER})`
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

const create = (input: Partial<NewAccount> & { name: string }, userId = OWNER) =>
  createAccount(db(), userId, { behavior: 'payment', ...input })

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('an account is created with what it is given, in euros and empty by default', async () => {
  const plain = await create({ name: 'Checking' })
  assert.deepEqual(plain, {
    id: plain.id,
    userId: OWNER,
    name: 'Checking',
    institution: null,
    behavior: 'payment',
    currency: 'EUR',
    openingBalance: '0.00',
    openedOn: null,
    closedOn: null,
  })
  const whole = await create({
    name: 'Broker',
    institution: 'Acme',
    behavior: 'investment',
    openingBalance: '-10.005',
    openedOn: on('2026-01-31'),
  })
  assert.deepEqual(await accountOf(db(), OWNER, whole.id), whole)
  assert.deepEqual(
    [whole.institution, whole.behavior, whole.openingBalance, whole.openedOn],
    ['Acme', 'investment', '-10.01', '2026-01-31'],
  )
})

test('an account corrects its name, its institution and its behavior', async () => {
  const account = await create({ name: 'Curent', institution: 'Bank' })

  const fixed = await editAccount(db(), OWNER, account.id, {
    name: 'Courant',
    institution: null,
    behavior: 'savings',
  })
  assert.equal(fixed.name, 'Courant')
  assert.equal(fixed.institution, null)
  assert.equal(fixed.behavior, 'savings')

  // An empty correction is not an error: it changes nothing.
  assert.deepEqual(await editAccount(db(), OWNER, account.id, {}), fixed)
})

test('a name already taken is refused, whether created or corrected', async () => {
  await create({ name: 'Courant' })
  const savings = await create({ name: 'Livret', behavior: 'savings' })

  await assert.rejects(create({ name: 'courant' }), refusal('account_exists'))
  await assert.rejects(editAccount(db(), OWNER, savings.id, { name: 'COURANT' }), refusal('account_exists'))
  // The names of someone else are free.
  assert.equal((await create({ name: 'Courant' }, STRANGER)).name, 'Courant')
})

test('the behavior of an account holding investment operations no longer moves', async () => {
  const account = await create({ name: 'PEA', behavior: 'investment' })
  await recordCashEntry(db(), OWNER, { accountId: account.id, happenedOn: on('2026-02-01'), amount: '-12' })

  await assert.rejects(
    editAccount(db(), OWNER, account.id, { behavior: 'payment' }),
    refusal('account_has_operations'),
  )
  // Everything else about it still corrects, and so does the same behavior.
  assert.equal((await editAccount(db(), OWNER, account.id, { name: 'PEA Bourse' })).name, 'PEA Bourse')
  assert.equal(
    (await editAccount(db(), OWNER, account.id, { behavior: 'investment' })).behavior,
    'investment',
  )
})

test('the behavior of an account that plans feed no longer moves', async () => {
  const account = await create({ name: 'PEA', behavior: 'investment' })
  let asked = 0
  const fed = (count: number) => ({
    plans: async () => {
      asked++
      return count
    },
  })
  const becomes = (behavior: AccountBehavior, count: number) =>
    editAccount(db(), OWNER, account.id, { behavior }, fed(count))

  await assert.rejects(becomes('savings', 1), refusal('account_has_plans'))
  assert.equal((await becomes('savings', 0)).behavior, 'savings')
  await becomes('investment', 0)

  // Counted only when the behavior moves, and once nothing else holds it where it is.
  asked = 0
  await becomes('investment', 1)
  await editAccount(db(), OWNER, account.id, { name: 'PEA Bourse' }, fed(1))
  await assert.rejects(
    editAccount(db(), STRANGER, account.id, { behavior: 'savings' }, fed(1)),
    refusal('account_not_found'),
  )
  await recordCashEntry(db(), OWNER, { accountId: account.id, happenedOn: on('2026-02-01'), amount: '-12' })
  await assert.rejects(becomes('savings', 1), refusal('account_has_operations'))
  assert.equal(asked, 0)
})

test('closing the wrong account is not a dead end', async () => {
  const account = await create({ name: 'Courant' })

  await closeAccount(db(), OWNER, account.id, on('2026-01-31'))
  assert.equal((await listAccounts(db(), OWNER, TODAY))[0]?.closedOn, '2026-01-31')
  assert.equal((await reopenAccount(db(), OWNER, account.id)).closedOn, null)
})

test('an opening is corrected like anything else, and needs the day it holds from', async () => {
  const account = await create({ name: 'Checking' })
  const listed = async () => (await listAccounts(db(), OWNER, TODAY))[0]
  assert.equal((await listed())?.balance, '0.00')

  await assert.rejects(
    editAccount(db(), OWNER, account.id, { openingBalance: '1200' }),
    refusal('opening_needs_its_day'),
  )
  await assert.rejects(create({ name: 'Other', openingBalance: '1200' }), refusal('opening_needs_its_day'))

  // A statement read wrong is the likeliest correction: 1200 was 1250.
  await editAccount(db(), OWNER, account.id, { openingBalance: '1200', openedOn: on('2026-01-05') })
  await editAccount(db(), OWNER, account.id, { openingBalance: '1250' })
  const corrected = await listed()
  assert.equal(corrected?.openingBalance, '1250.00')
  assert.equal(corrected?.balance, '1250.00')
  // The day alone cannot go while there is money to date.
  await assert.rejects(
    editAccount(db(), OWNER, account.id, { openedOn: null }),
    refusal('opening_needs_its_day'),
  )

  // Overdrawn is a legitimate takeover, and clearing the opening is too.
  await editAccount(db(), OWNER, account.id, { openingBalance: '-80' })
  assert.equal((await listed())?.balance, '-80.00')
  await editAccount(db(), OWNER, account.id, { openingBalance: '0' })
  assert.equal((await listed())?.balance, '0.00')
})

test('account_exists: a name recorded with blanks around it is taken, and may lose them', async () => {
  const booklet = await create({ name: 'Livret ' })
  const other = await create({ name: 'Other' })
  await assert.rejects(create({ name: 'livret' }), refusal('account_exists'))
  await assert.rejects(editAccount(db(), OWNER, other.id, { name: 'Livret' }), refusal('account_exists'))
  assert.equal((await editAccount(db(), OWNER, booklet.id, { name: 'Livret' })).name, 'Livret')
})

test('two corrections at once cannot leave an opening without its day', async () => {
  const account = await create({ name: 'Checking', openedOn: on('2026-01-05') })
  const outcomes = await Promise.allSettled([
    db().begin((tx) => editAccount(tx, OWNER, account.id, { openedOn: null })),
    db().begin((tx) => editAccount(tx, OWNER, account.id, { openingBalance: '50' })),
  ])
  assert.deepEqual(outcomes.map((o) => o.status).sort(), ['fulfilled', 'rejected'])
  const { openingBalance, openedOn } = await accountOf(db(), OWNER, account.id)
  assert.ok(openingBalance === '0.00' || openedOn !== null)
})

test('invalid_input: a behavior that does not exist, an opening the column cannot hold', async () => {
  const account = await create({ name: 'Checking' })
  const behavior = 'crypto' as AccountBehavior
  await assert.rejects(create({ name: 'Other', behavior }), refusal('invalid_input'))
  await assert.rejects(editAccount(db(), OWNER, account.id, { behavior }), refusal('invalid_input'))

  const opening = { openingBalance: '-9999999999.995', openedOn: TODAY }
  await assert.rejects(create({ name: 'Other', ...opening }), refusal('invalid_input'))
  await assert.rejects(editAccount(db(), OWNER, account.id, opening), refusal('invalid_input'))
  assert.deepEqual(await accountOf(db(), OWNER, account.id), account)
})

test('correcting something that is not yours fails as missing', async () => {
  const theirs = await create({ name: 'Theirs' }, STRANGER)
  for (const id of [theirs.id, MISSING]) {
    await assert.rejects(editAccount(db(), OWNER, id, { name: 'Mine' }), refusal('account_not_found'))
    await assert.rejects(closeAccount(db(), OWNER, id, TODAY), refusal('account_not_found'))
    await assert.rejects(reopenAccount(db(), OWNER, id), refusal('account_not_found'))
  }
  assert.deepEqual(await accountOf(db(), STRANGER, theirs.id), theirs)
})
