import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { createSubscription } from '@abacus/core/services/commitments'
import * as ledger from '@abacus/ledger'
import { type CalendarDate, closeDb, db, inTransaction, parseCalendarDate } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  accounts,
  type Context,
  cardStatements,
  cards,
  contextFor,
  createAccount,
  createCard,
  deleteCard,
  editCard,
  Refusal,
  type RefusalCode,
  setTimeZone,
  undoStatement,
  validateStatement,
} from '../index.ts'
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
afterEach(() => mock.timers.reset())
after(async () => {
  await empty()
  await closeDb()
})

const day = (raw: string): CalendarDate => parseCalendarDate(raw) ?? assert.fail(raw)
const on = async (today: string): Promise<Context> => ({ ...(await contextFor('first')), today: day(today) })
const eur = (amount: string) => ({ amount, currency: 'EUR' })
const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const DEFERRED = {
  name: 'Gold',
  expiryMonth: '2029-09',
  debitMode: 'deferred',
  statementDay: 25,
  statementShift: 'none',
  debitDay: 31,
  debitShift: 'none',
} as const

/** A deferred card on a current account, and someone to pay with it. */
async function goldCard(me: Context) {
  const { id: accountId } = await createAccount(me, { name: 'Checking', behavior: 'payment' })
  const card = await createCard(me, { ...DEFERRED, accountId })
  const { actor } = await inTransaction((tx) =>
    ledger.resolveActor(tx, 'first', { name: 'Shop', create: true }),
  )
  const buy = (amount: string, happenedOn: string) =>
    inTransaction((tx) =>
      ledger.declareMovement(tx, 'first', {
        happenedOn: day(happenedOn),
        amount,
        sourceAccountId: accountId,
        targetActorId: actor.id,
        cardId: card.id,
      }),
    )
  return { accountId, card, actor, buy }
}

test('a card statement can be debited on the day of the person, and not after', async () => {
  // November 1st in Auckland, still October 31st in New York.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  await setTimeZone(await contextFor('first'), { timeZone: 'Pacific/Auckland' })
  const me = await contextFor('first')
  const { buy } = await goldCard(me)
  const id = (await buy('40', '2026-10-20')).cardStatementId ?? assert.fail('no statement')

  await assert.rejects(
    validateStatement(me, { id, debitedOn: '2026-11-02' }),
    refusal('statement_debit_ahead'),
  )
  assert.equal((await validateStatement(me, { id, debitedOn: '2026-11-01' })).debitedOn, '2026-11-01')

  await setTimeZone(me, { timeZone: 'America/New_York' })
  await assert.rejects(
    validateStatement(await contextFor('first'), { id, debitedOn: '2026-11-01' }),
    refusal('statement_debit_ahead'),
  )
})

test('a card says what it owes, what it paid this month, and where each statement stands', async () => {
  const me = await on('2026-10-31')
  const { card, buy } = await goldCard(me)
  await buy('10', '2026-09-26')
  await buy('5.5', '2026-10-20')
  await buy('7', '2026-10-28')
  const waiting = { debitedOn: null, purchases: 2, closed: true, toValidate: true }
  const [listed] = await cards(me, {})
  assert.deepEqual(listed, {
    ...card,
    pending: [
      {
        id: listed?.pending[0]?.id,
        cutOffOn: '2026-10-25',
        dueOn: '2026-10-31',
        amount: eur('15.50'),
        ...waiting,
      },
      {
        id: listed?.pending[1]?.id,
        cutOffOn: '2026-11-25',
        dueOn: '2026-11-30',
        amount: eur('7.00'),
        debitedOn: null,
        purchases: 1,
        closed: false,
        toValidate: false,
      },
    ],
    owed: eur('22.50'),
    paidThisMonth: eur('12.50'),
    nextDebitOn: '2026-10-31',
    expired: false,
    expiring: false,
  })
})

test('the statement a validation is about is the oldest closed one that waits', async () => {
  const me = await on('2026-10-31')
  const { card, buy } = await goldCard(me)
  const proposed = async (context = me) => (await cardStatements(context, { cardId: card.id })).proposed
  assert.equal(await proposed(), null)
  const running = (await buy('7', '2026-10-28')).cardStatementId
  // On the day of the cut-off a purchase still joins the cycle.
  assert.equal(await proposed(await on('2026-11-25')), null)
  assert.equal(await proposed(await on('2026-11-26')), running)

  const october = (await buy('5', '2026-10-20')).cardStatementId ?? assert.fail('no statement')
  const september = (await buy('5', '2026-09-20')).cardStatementId ?? assert.fail('no statement')
  assert.equal(await proposed(), september)
  await validateStatement(me, { id: september, debitedOn: '2026-09-30' })
  assert.equal(await proposed(), october)
  assert.deepEqual(
    (await cardStatements(me, { cardId: card.id })).statements.map(({ id }) => id),
    [running, october, september],
  )
})

test('a debit stated enters the balance, and leaves it once taken back', async () => {
  const me = await on('2026-10-31')
  const { buy } = await goldCard(me)
  const id = (await buy('40', '2026-10-20')).cardStatementId ?? assert.fail('no statement')
  const balance = async () => (await accounts(me, {}))[0]?.balance.amount
  assert.equal(await balance(), '0.00')
  const validated = await validateStatement(me, { id, debitedOn: '2026-10-30' })
  assert.deepEqual([validated.toValidate, validated.amount], [false, eur('40.00')])
  assert.equal(await balance(), '-40.00')
  assert.equal((await undoStatement(me, { id })).debitedOn, null)
  assert.equal(await balance(), '0.00')
})

test('a card billed for a subscription keeps its account, and stays', async () => {
  const me = await on('2026-10-31')
  const { card, accountId, actor } = await goldCard(me)
  const { id: other } = await createAccount(me, { name: 'Other', behavior: 'payment' })
  await createSubscription('first', {
    label: 'Music',
    actorId: actor.id,
    accountId,
    cardId: card.id,
    amount: 10,
    periodUnit: 'month',
    firstDueOn: '2026-11-05',
  })
  await assert.rejects(editCard(me, { id: card.id, accountId: other }), refusal('card_in_use'))
  await assert.rejects(deleteCard(me, { id: card.id }), refusal('card_in_use'))
  assert.equal((await editCard(me, { id: card.id, name: 'Green' })).accountId, accountId)

  await db()`delete from commitment where user_id = 'first'`
  assert.equal((await editCard(me, { id: card.id, accountId: other })).accountId, other)
  await deleteCard(me, { id: card.id })
  assert.deepEqual(await cards(me, {}), [])
})

test('what a card cannot be is refused by name, and nothing is recorded', async () => {
  const me = await on('2026-10-31')
  const { id: accountId } = await createAccount(me, { name: 'Checking', behavior: 'payment' })
  const input = { ...DEFERRED, accountId }
  for (const [wrong, code] of [
    [{ statementDay: 32 }, 'bad_card_day'],
    [{ debitDay: 1.5 }, 'bad_card_day'],
    [{ debitShift: 'sideways' as 'none' }, 'bad_card_shift'],
    [{ expiryMonth: '2029-13' }, 'bad_month'],
    [{ debitMode: 'immediate' }, 'schedule_on_immediate'],
    [{ debitMode: 'later' as 'deferred' }, 'invalid_input'],
  ] as const)
    await assert.rejects(createCard(me, { ...input, ...wrong }), refusal(code), JSON.stringify(wrong))
  await assert.rejects(
    createCard(me, { name: 'Gold', accountId, expiryMonth: '2029-09', debitMode: 'deferred' }),
    refusal('deferred_needs_schedule'),
  )
  assert.deepEqual(await cards(me, {}), [])
})

test('the cards and the statements of one are read in the same number of queries however many there are', async () => {
  const me = await on('2026-10-31')
  const { card, accountId } = await goldCard(me)
  const addCards = async (from: number, to: number) => {
    await db()`
      with added as (
        insert into ledger.card (user_id, name, account_id, expiry_month, debit_mode)
        select 'first', 'Card ' || n, ${accountId}, '2030-01-01', 'deferred'
        from generate_series(${from}::int, ${to}::int) n returning id
      )
      insert into ledger.card_statement (card_id, cut_off_on, due_on) select id, '2026-10-25', '2026-10-31' from added
    `
  }
  await assertSameQueryCount(() => cards(me, {}), addCards)
  await assertSameQueryCount(
    () => cardStatements(me, { cardId: card.id }),
    async (from, to) => {
      await db()`
        insert into ledger.card_statement (card_id, cut_off_on, due_on)
        select ${card.id}, '2000-01-01'::date + n, '2000-01-01'::date + n
        from generate_series(${from}::int, ${to}::int) n
      `
    },
  )
})
