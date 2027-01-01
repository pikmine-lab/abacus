import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { declareAsset } from '@abacus/core/services/investments'
import { flowTotals } from '@abacus/core/services/reports'
import * as ledger from '@abacus/ledger'
import { type CalendarDate, closeDb, db, inTransaction, parseCalendarDate } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  cancelCommitment,
  closeAccount,
  contextFor,
  createAccount,
  createInvestmentPlan,
  editAccount,
  editCommitment,
  Refusal,
  type RefusalCode,
  reopenAccount,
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
    insert into auth_user (id, name, email, "emailVerified") values
      ('first', 'first', 'first@test.local', true), ('second', 'second', 'second@test.local', true)
  `
})
afterEach(() => mock.timers.reset())
after(async () => {
  await empty()
  await closeDb()
})

const day = (raw: string): CalendarDate => parseCalendarDate(raw) ?? assert.fail(raw)
const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const accountsKept = async () =>
  (await db()<{ count: number }[]>`select count(*)::int as count from ledger.account`)[0]?.count

test('an account taken over starts at what it already held, and no flow says so', async () => {
  const me = await contextFor('first')
  const account = await createAccount(me, {
    name: 'Checking',
    behavior: 'payment',
    openingBalance: '3000',
    openedOn: '2026-01-01',
  })
  assert.deepEqual(account, {
    id: account.id,
    name: 'Checking',
    institution: null,
    behavior: 'payment',
    currency: 'EUR',
    openingBalance: { amount: '3000.00', currency: 'EUR' },
    openedOn: '2026-01-01',
    closedOn: null,
  })
  await inTransaction(async (tx) => {
    const { actor } = await ledger.resolveActor(tx, 'first', { name: 'Shop', create: true })
    await ledger.declareMovement(tx, 'first', {
      happenedOn: day('2026-02-10'),
      amount: '200',
      sourceAccountId: account.id,
      targetActorId: actor.id,
    })
  })

  const [listed] = await ledger.listAccounts(db(), 'first', day('2026-02-28'))
  assert.equal(listed?.balance, '2800.00')

  // The reason the whole thing exists: the bank says 2800 and the ledger
  // agrees, where without an opening it would have reported 3000 missing.
  const check = await inTransaction((tx) =>
    ledger.recordBalanceCheck(tx, 'first', {
      accountId: account.id,
      declaredBalance: '2800',
      checkedOn: day('2026-02-28'),
    }),
  )
  assert.equal(check.gap, '0.00')

  // The opening is not a flow: the month it lands in shows the spending alone.
  const totals = await flowTotals('first', '2026-01-01', '2026-02-28')
  assert.equal(totals.income, '0.00')
  assert.equal(totals.expenseGross, '200.00')
})

test('a correction leaves what it does not name, and null clears', async () => {
  const me = await contextFor('first')
  const { id } = await createAccount(me, {
    name: 'Checking',
    behavior: 'payment',
    institution: 'Bank',
    openingBalance: '-12.5',
    openedOn: '2026-01-01',
  })
  const renamed = await editAccount(me, { id, name: 'Household' })
  assert.equal(renamed.institution, 'Bank')
  assert.deepEqual(renamed.openingBalance, { amount: '-12.50', currency: 'EUR' })
  const cleared = await editAccount(me, { id, institution: null, openingBalance: '0', openedOn: null })
  assert.deepEqual([cleared.institution, cleared.openedOn, cleared.name], [null, null, 'Household'])
})

test('an account that a placement feeds, stopped or not, changes in everything but its nature', async () => {
  const me = await contextFor('first')
  const checking = await createAccount(me, { name: 'Checking', behavior: 'payment' })
  const broker = await createAccount(me, { name: 'Broker', behavior: 'investment' })
  const fund = await declareAsset('first', { name: 'Fund' })
  const { commitment } = await createInvestmentPlan(me, {
    label: 'Monthly fund',
    accountId: checking.id,
    targetAccountId: broker.id,
    asset: { id: fund.id },
    amount: '100',
    periodUnit: 'month',
    firstDueOn: '2026-02-02',
  })
  const turned = () => editAccount(me, { id: broker.id, name: 'Turned', behavior: 'savings' })
  await assert.rejects(turned(), refusal('account_has_plans'))
  await cancelCommitment(me, { id: commitment.id })
  await assert.rejects(turned(), refusal('account_has_plans'))
  await assert.rejects(
    editAccount(await contextFor('second'), { id: broker.id, behavior: 'savings' }),
    refusal('account_not_found'),
  )
  const renamed = await editAccount(me, { id: broker.id, name: 'Shares', behavior: 'investment' })
  assert.deepEqual([renamed.name, renamed.behavior], ['Shares', 'investment'])
  // The account it leaves feeds on nothing, and a plan gone elsewhere holds its former one no more.
  assert.equal((await editAccount(me, { id: checking.id, behavior: 'savings' })).behavior, 'savings')
  const other = await createAccount(me, { name: 'Other', behavior: 'investment' })
  await editCommitment(me, { id: commitment.id, targetAccountId: other.id })
  assert.equal((await turned()).behavior, 'savings')
})

test('an account closed without a day closes on the day of the person', async () => {
  // November 1st in Auckland, still October 31st in New York.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  await setTimeZone(await contextFor('first'), { timeZone: 'Pacific/Auckland' })
  const me = await contextFor('first')
  const { id } = await createAccount(me, { name: 'Checking', behavior: 'payment' })
  assert.equal((await closeAccount(me, { id })).closedOn, '2026-11-01')
  assert.equal((await reopenAccount(me, { id })).closedOn, null)
  assert.equal((await closeAccount(me, { id, closedOn: '2026-10-15' })).closedOn, '2026-10-15')
})

test('a day that does not exist is refused, and nothing is recorded', async () => {
  const me = await contextFor('first')
  const input = { name: 'Checking', behavior: 'payment' } as const
  await assert.rejects(createAccount(me, { ...input, openedOn: '2026-02-31' }), refusal('bad_day'))
  assert.equal(await accountsKept(), 0)

  const { id } = await createAccount(me, input)
  await assert.rejects(closeAccount(me, { id, closedOn: '2026-02-31' }), refusal('bad_day'))
  await assert.rejects(editAccount(me, { id, openedOn: '2026-13-01' }), refusal('bad_day'))
  const [kept] = await ledger.listAccounts(db(), 'first', me.today)
  assert.deepEqual([kept?.closedOn, kept?.openedOn], [null, null])
})

test('the rules of an account refuse with their own code', async () => {
  const me = await contextFor('first')
  const input = { name: 'Checking', behavior: 'payment' } as const
  await assert.rejects(
    createAccount(me, { ...input, openingBalance: '10' }),
    refusal('opening_needs_its_day'),
  )
  await createAccount(me, input)
  await assert.rejects(createAccount(me, { ...input, name: 'CHECKING' }), refusal('account_exists'))
  await assert.rejects(closeAccount(me, { id: 'not-an-id' }), refusal('invalid_input'))
  assert.equal(await accountsKept(), 1)
})
