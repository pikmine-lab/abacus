import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { closeAccount, createAccount } from './accounts.ts'
import { listAccounts } from './balance.ts'
import { type CardEdit, type CardInput, createCard, deleteCard, editCard, listCards } from './cards.ts'
import { recordBalanceCheck } from './checks.ts'
import { declareMovement, getMovements } from './movements.ts'
import { cardOf } from './rows.ts'
import { cardStatements, confirmStatement, placeOnCard } from './statements.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'cards-owner'
const STRANGER = 'cards-stranger'
const USERS = [OWNER, STRANGER]
const NOTHING = { commitments: 0 }

async function emptyCards(): Promise<void> {
  await db()`delete from ledger.movement where user_id in ${db()(USERS)}`
  await db()`delete from ledger.card where user_id in ${db()(USERS)}`
}

async function empty(): Promise<void> {
  await emptyCards()
  await db()`delete from ledger.balance_check where user_id in ${db()(USERS)}`
  await db()`delete from ledger.account where user_id in ${db()(USERS)}`
  await db()`delete from ledger.actor where user_id in ${db()(USERS)}`
  await db()`delete from auth_user where id in ${db()(USERS)}`
}

const ids = { checking: '', other: '', savings: '', closed: '', ofStranger: '', shop: '' }

before(async () => {
  await empty()
  for (const id of USERS)
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  const account = async (
    userId: string,
    name: string,
    behavior = 'payment',
    closedOn: string | null = null,
  ) => {
    const [row] = await db()<[{ id: string }]>`
      insert into ledger.account (user_id, name, behavior, closed_on)
      values (${userId}, ${name}, ${behavior}, ${closedOn}) returning id
    `
    return row.id
  }
  ids.checking = await account(OWNER, 'Checking')
  ids.other = await account(OWNER, 'Other')
  ids.savings = await account(OWNER, 'Savings', 'savings')
  ids.closed = await account(OWNER, 'Old checking', 'payment', '2026-01-31')
  ids.ofStranger = await account(STRANGER, 'Checking')
  const [shop] = await db()<[{ id: string }]>`
    insert into ledger.actor (user_id, name) values (${OWNER}, 'Shop') returning id
  `
  ids.shop = shop.id
})
beforeEach(emptyCards)
after(async () => {
  await empty()
  await closeDb()
})

const day = (raw: string) => raw as CalendarDate
const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const immediate = (over: Partial<CardInput> = {}): CardInput => ({
  name: 'Blue',
  accountId: ids.checking,
  expiryMonth: '2029-09',
  debitMode: 'immediate',
  ...over,
})
const SCHEDULE = { statementDay: 25, statementShift: 'none', debitDay: 31, debitShift: 'previous' } as const
const deferred = (over: Partial<CardInput> = {}): CardInput =>
  immediate({ name: 'Gold', debitMode: 'deferred', ...SCHEDULE, ...over })

/** What a card paid on a day, or was credited back, as a movement. */
async function pay(cardId: string, on: string, amount: string, way: 'expense' | 'income' = 'expense') {
  const card = await cardOf(db(), OWNER, cardId)
  const { statementId, purchasedOn, happenedOn } = await placeOnCard(db(), card, day(on))
  const [account, actor] = way === 'expense' ? ['source', 'target'] : ['target', 'source']
  await db()`
    insert into ledger.movement ${db()({
      userId: OWNER,
      happenedOn,
      amount,
      [`${account}AccountId`]: card.accountId,
      [`${actor}ActorId`]: ids.shop,
      cardId,
      purchasedOn,
      cardStatementId: statementId,
    })}
  `
}

const WRONG_SCHEDULES: [RefusalCode, CardEdit][] = [
  ['bad_card_day', { statementDay: 0 }],
  ['bad_card_day', { statementDay: 32 }],
  ['bad_card_day', { debitDay: 0 }],
  ['bad_card_day', { debitDay: 1.5 }],
  ['bad_card_shift', { statementShift: 'later' as 'next' }],
  ['bad_card_shift', { debitShift: 'later' as 'next' }],
  ['schedule_on_immediate', { debitMode: 'immediate', statementDay: 25 }],
  ['schedule_on_immediate', { debitMode: 'immediate', debitShift: 'none' }],
  ['invalid_input', { debitMode: 'later' as 'deferred' }],
]
for (const [code, wrong] of WRONG_SCHEDULES)
  test(`${code}: ${JSON.stringify(wrong)} is refused on a new card as on a corrected one`, async () => {
    // Only the wrong field accompanies an immediate card: the whole schedule would be refused with it.
    const input = wrong.debitMode === 'immediate' ? immediate(wrong) : deferred(wrong)
    await assert.rejects(createCard(db(), OWNER, input), refusal(code))
    const card = await createCard(db(), OWNER, deferred())
    await assert.rejects(editCard(db(), OWNER, card.id, wrong, NOTHING), refusal(code))
    assert.deepEqual(await cardOf(db(), OWNER, card.id), card)
  })

test('deferred_needs_schedule: a deferred card states its four fields, or is not one', async () => {
  for (const missing of Object.keys(SCHEDULE)) {
    const { [missing as 'debitDay']: _, ...input } = deferred()
    await assert.rejects(createCard(db(), OWNER, input), refusal('deferred_needs_schedule'), missing)
  }
  // Switching mode merges nothing into what the card had: it had none.
  const card = await createCard(db(), OWNER, immediate())
  await assert.rejects(
    editCard(db(), OWNER, card.id, { debitMode: 'deferred', debitDay: 5 }, NOTHING),
    refusal('deferred_needs_schedule'),
  )
})

test('a card that no longer defers keeps nothing of its schedule', async () => {
  const card = await createCard(db(), OWNER, deferred())
  assert.deepEqual(await editCard(db(), OWNER, card.id, { debitMode: 'immediate' }, NOTHING), {
    ...card,
    debitMode: 'immediate',
    statementDay: null,
    statementShift: null,
    debitDay: null,
    debitShift: null,
  })
})

test('bad_month: the expiry is kept as the first day of its month, and must be a month', async () => {
  const card = await createCard(db(), OWNER, immediate({ expiryMonth: '2029-09-17' }))
  assert.equal(card.expiryMonth, '2029-09-01')
  const renewed = await editCard(db(), OWNER, card.id, { expiryMonth: '2032-11' }, NOTHING)
  assert.equal(renewed.expiryMonth, '2032-11-01')
  await assert.rejects(
    createCard(db(), OWNER, immediate({ name: 'Other', expiryMonth: '2029-13' })),
    refusal('bad_month'),
  )
  await assert.rejects(editCard(db(), OWNER, card.id, { expiryMonth: 'soon' }, NOTHING), refusal('bad_month'))
})

test('a card debits an open current account of its owner, new or corrected', async () => {
  const card = await createCard(db(), OWNER, immediate())
  for (const [accountId, code] of [
    [ids.savings, 'card_needs_payment_account'],
    [ids.closed, 'account_closed'],
    [ids.ofStranger, 'account_not_found'],
  ] as const) {
    await assert.rejects(createCard(db(), OWNER, immediate({ name: 'New', accountId })), refusal(code))
    await assert.rejects(editCard(db(), OWNER, card.id, { accountId }, NOTHING), refusal(code))
  }
  assert.equal((await editCard(db(), OWNER, card.id, { accountId: ids.other }, NOTHING)).accountId, ids.other)
})

test('card_exists: a name is held once per user, whatever its case', async () => {
  await createCard(db(), OWNER, immediate())
  const other = await createCard(db(), OWNER, immediate({ name: 'Green' }))
  await assert.rejects(createCard(db(), OWNER, immediate({ name: 'BLUE' })), refusal('card_exists'))
  await assert.rejects(editCard(db(), OWNER, other.id, { name: 'blue' }, NOTHING), refusal('card_exists'))
  await createCard(db(), STRANGER, immediate({ accountId: ids.ofStranger }))
})

test('card_exists: a name recorded with blanks around it is taken, and may lose them', async () => {
  const spaced = await createCard(db(), OWNER, immediate({ name: 'Blue ' }))
  const other = await createCard(db(), OWNER, immediate({ name: 'Green' }))
  await assert.rejects(createCard(db(), OWNER, immediate()), refusal('card_exists'))
  await assert.rejects(editCard(db(), OWNER, other.id, { name: 'blue' }, NOTHING), refusal('card_exists'))
  assert.equal((await editCard(db(), OWNER, spaced.id, { name: 'Blue' }, NOTHING)).name, 'Blue')
})

test('two corrections of a card at once are both kept', async () => {
  const card = await createCard(db(), OWNER, immediate())
  let renewing: ReturnType<typeof editCard> | undefined
  await inTransaction(async (tx) => {
    await editCard(tx, OWNER, card.id, { name: 'Green' }, NOTHING)
    renewing = inTransaction((other) => editCard(other, OWNER, card.id, { expiryMonth: '2032-11' }, NOTHING))
    await wait(100)
  })
  assert.deepEqual(await renewing, { ...card, name: 'Green', expiryMonth: '2032-11-01' })
})

test('card_in_use: what another module bills to a card holds it as its movements do', async () => {
  const card = await createCard(db(), OWNER, immediate())
  const billed = { commitments: 1 }
  await assert.rejects(deleteCard(db(), OWNER, card.id, billed), refusal('card_in_use'))
  await assert.rejects(
    editCard(db(), OWNER, card.id, { accountId: ids.other }, billed),
    refusal('card_in_use'),
  )
  // Everything else is corrected all the same, its own account given back included.
  const corrected = await editCard(db(), OWNER, card.id, { name: 'Green', accountId: ids.checking }, billed)
  assert.equal(corrected.name, 'Green')

  await pay(card.id, '2026-03-02', '5')
  await assert.rejects(deleteCard(db(), OWNER, card.id, NOTHING), refusal('card_in_use'))
  await assert.rejects(
    editCard(db(), OWNER, card.id, { accountId: ids.other }, NOTHING),
    refusal('card_in_use'),
  )
})

test('card_not_found: the card of someone else is neither listed, corrected nor deleted', async () => {
  const card = await createCard(db(), OWNER, immediate())
  await assert.rejects(
    editCard(db(), STRANGER, card.id, { name: 'Mine' }, NOTHING),
    refusal('card_not_found'),
  )
  await assert.rejects(deleteCard(db(), STRANGER, card.id, NOTHING), refusal('card_not_found'))
  assert.deepEqual(await listCards(db(), STRANGER, day('2026-03-15')), [])
  assert.deepEqual(await cardOf(db(), OWNER, card.id), card)
})

test('a card says what it owes, what it paid this month by the day of the purchase, and its next debit', async () => {
  const gold = await createCard(db(), OWNER, deferred())
  const blue = await createCard(db(), OWNER, immediate())
  await pay(gold.id, '2026-02-28', '100')
  await pay(gold.id, '2026-03-01', '20.10')
  await pay(gold.id, '2026-03-31', '7.05')
  await pay(gold.id, '2026-03-10', '5', 'income')
  await pay(gold.id, '2026-04-01', '1000')
  await pay(blue.id, '2026-02-28', '1')
  await pay(blue.id, '2026-03-31', '2')

  const [first, second] = await listCards(db(), OWNER, day('2026-03-15'))
  assert.deepEqual(first, {
    ...blue,
    pending: [],
    owed: '0.00',
    paidThisMonth: '2.00',
    nextDebitOn: null,
    expired: false,
    expiring: false,
  })
  assert.ok(second)
  const { pending, ...state } = second
  assert.deepEqual(state, {
    ...gold,
    owed: '1122.15',
    paidThisMonth: '22.15',
    nextDebitOn: '2026-03-31',
    expired: false,
    expiring: false,
  })
  assert.deepEqual(
    pending.map(({ cutOffOn, amount, purchases }) => [cutOffOn, amount, purchases]),
    [
      ['2026-03-25', '115.10', 3],
      ['2026-04-25', '1007.05', 2],
    ],
  )

  // Once debited, a statement is no longer owed; its purchases stay paid in their month.
  await db()`update ledger.card_statement set debited_on = '2026-03-31' where id = ${pending[0]?.id ?? ''}`
  const [, debited] = await listCards(db(), OWNER, day('2026-03-31'))
  assert.equal(debited?.owed, '1007.05')
  assert.equal(debited?.paidThisMonth, '22.15')
  assert.equal(debited?.nextDebitOn, '2026-04-30')
})

test('what a card paid in the month counts every purchase, past a thousand', async () => {
  const card = await createCard(db(), OWNER, immediate())
  await db()`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id, card_id)
    select ${OWNER}, '2026-03-02', 0.01, ${ids.checking}, ${ids.shop}, ${card.id} from generate_series(1, 1001)
  `
  assert.equal((await listCards(db(), OWNER, day('2026-03-15')))[0]?.paidThisMonth, '10.01')
})

test('a card is expiring from the month before its last one, and expired after it', async () => {
  await createCard(db(), OWNER, immediate({ expiryMonth: '2027-01' }))
  const on = async (today: string) => {
    const [card] = await listCards(db(), OWNER, day(today))
    return [card?.expiring, card?.expired]
  }
  assert.deepEqual(await on('2026-11-30'), [false, false])
  assert.deepEqual(await on('2026-12-01'), [true, false])
  assert.deepEqual(await on('2027-01-31'), [true, false])
  assert.deepEqual(await on('2027-02-01'), [false, true])
})

/** What a card of the checking account paid at the shop. */
const buy = (cardId: string, on: string, amount: string, sourceAccountId = ids.checking) =>
  declareMovement(db(), OWNER, {
    happenedOn: day(on),
    amount,
    sourceAccountId,
    targetActorId: ids.shop,
    cardId,
  })

/** An account of its own for each test, which held 1000 before the first purchase. */
const opened = () =>
  createAccount(db(), OWNER, {
    name: `Opened ${crypto.randomUUID()}`,
    behavior: 'payment',
    openingBalance: '1000',
    openedOn: day('2026-01-01'),
  })
const check = (accountId: string, declaredBalance: string, on: string) =>
  recordBalanceCheck(db(), OWNER, { accountId, declaredBalance, checkedOn: day(on) })

test('a deferred purchase leaves the balance untouched until its statement is debited, and no check in between reports a gap', async () => {
  const account = await opened()
  const card = await createCard(db(), OWNER, deferred({ accountId: account.id }))

  // Bought after the January cut-off: expected on the last working day of
  // February, Friday the 27th (the 28th is a Saturday).
  const purchase = await buy(card.id, '2026-01-26', '120', account.id)
  assert.equal(purchase.purchasedOn, '2026-01-26')
  assert.equal(purchase.happenedOn, '2026-02-27')
  assert.equal(purchase.cardId, card.id)
  assert.ok(purchase.cardStatementId)

  const between = await check(account.id, '1000', '2026-02-10')
  assert.equal(between.gap, '0.00')
  // Past the expected day, still nothing has left the account as far as the ledger knows.
  const pastExpected = await check(account.id, '1000', '2026-03-02')
  assert.equal(pastExpected.gap, '0.00')

  // The bank debited it on Thursday the 26th: stating it moves the purchase there.
  await confirmStatement(db(), OWNER, purchase.cardStatementId, day('2026-02-26'), day('2026-03-15'))
  const [moved] = await getMovements(db(), OWNER, [purchase.id])
  assert.equal(moved?.happenedOn, '2026-02-26')
  const afterDebit = await check(account.id, '880', '2026-02-26')
  assert.equal(afterDebit.gap, '0.00')
})

test('stating the debit moves every purchase of the cycle, and only a day the bank can have debited it', async () => {
  const today = day('2026-08-10')
  const account = await opened()
  const card = await createCard(db(), OWNER, deferred({ accountId: account.id }))
  const first = await buy(card.id, '2026-06-27', '30', account.id)
  const second = await buy(card.id, '2026-07-20', '45', account.id)
  assert.equal(first.cardStatementId, second.cardStatementId)

  const waiting = async () => (await listCards(db(), OWNER, today))[0]?.pending
  const [pending] = (await waiting()) ?? []
  assert.equal(pending?.dueOn, '2026-07-31')
  assert.equal(pending.amount, '75.00')
  assert.equal(pending.purchases, 2)

  const state = (on: string | null) =>
    confirmStatement(db(), OWNER, pending.id, on === null ? null : day(on), today)
  await assert.rejects(state('2026-07-24'), refusal('statement_debit_before_cut_off'))
  await assert.rejects(state('2026-08-17'), refusal('statement_debit_ahead'))

  const dates = async () =>
    (await getMovements(db(), OWNER, [first.id, second.id])).map(({ happenedOn }) => happenedOn)
  const confirmed = await state('2026-08-03')
  assert.equal(confirmed.debitedOn, '2026-08-03')
  assert.deepEqual(await dates(), ['2026-08-03', '2026-08-03'])
  assert.equal((await waiting())?.length, 0)
  assert.equal((await cardStatements(db(), OWNER, card.id))[0]?.debitedOn, '2026-08-03')

  // Taken back: the purchases wait again on the expected day, off the balances.
  await state(null)
  assert.deepEqual(await dates(), ['2026-07-31', '2026-07-31'])
  assert.equal((await check(account.id, '1000', '2026-08-04')).gap, '0.00')
})

test('an account balance stops at today, and the card says what it will take', async () => {
  const today = day('2026-03-15')
  const account = await createAccount(db(), OWNER, {
    name: 'Opened',
    behavior: 'payment',
    openingBalance: '1000',
    openedOn: day('2026-01-01'),
  })
  // Cut off on the 28th, debited on the 5th: the debit always comes after today.
  const card = await createCard(
    db(),
    OWNER,
    deferred({ accountId: account.id, statementDay: 28, debitDay: 5, debitShift: 'none' }),
  )
  const purchase = await buy(card.id, today, '60', account.id)
  assert.ok(purchase.happenedOn > today)

  const listedAccount = (await listAccounts(db(), OWNER, today)).find(({ id }) => id === account.id)
  assert.equal(listedAccount?.balance, '1000.00')
  const [listed] = await listCards(db(), OWNER, today)
  assert.deepEqual(
    listed?.pending.map((s) => ({ dueOn: s.dueOn, amount: s.amount })),
    [{ dueOn: purchase.happenedOn, amount: '60.00' }],
  )
})

test('a corrected schedule moves the purchases still waiting, never those of a stated debit', async () => {
  const card = await createCard(db(), OWNER, deferred({ statementDay: 28, debitDay: 5, debitShift: 'none' }))
  const debited = await buy(card.id, '2026-01-10', '10')
  await confirmStatement(db(), OWNER, debited.cardStatementId ?? '', day('2026-02-05'), day('2026-03-15'))
  const waiting = await buy(card.id, '2026-03-10', '10')
  assert.equal(waiting.happenedOn, '2026-04-05')
  const read = async () => {
    const [stated, moved] = await getMovements(db(), OWNER, [debited.id, waiting.id])
    assert.ok(stated && moved)
    return { stated, moved }
  }

  // Debited on the 7th after all: the waiting purchase follows, the stated one stays.
  await editCard(db(), OWNER, card.id, { debitDay: 7 }, NOTHING)
  const later = await read()
  assert.equal(later.stated.happenedOn, '2026-02-05')
  assert.equal(later.moved.happenedOn, '2026-04-07')

  // No longer deferred: the waiting purchase goes back to its own day, off any statement.
  await editCard(db(), OWNER, card.id, { debitMode: 'immediate' }, NOTHING)
  const direct = await read()
  assert.equal(direct.stated.happenedOn, '2026-02-05')
  assert.equal(direct.moved.happenedOn, '2026-03-10')
  assert.equal(direct.moved.purchasedOn, null)
  assert.equal(direct.moved.cardStatementId, null)
  assert.deepEqual(
    (await cardStatements(db(), OWNER, card.id)).map((s) => s.debitedOn),
    ['2026-02-05'],
  )
})

test('a card is declared on a current account with a whole schedule, and stays while something names it', async () => {
  const refused = (over: Partial<CardInput>, code: RefusalCode) =>
    assert.rejects(createCard(db(), OWNER, immediate({ name: 'X', ...over })), refusal(code))
  await refused({ accountId: ids.savings }, 'card_needs_payment_account')
  await refused({ debitMode: 'deferred' }, 'deferred_needs_schedule')
  await refused({ debitDay: 5 }, 'schedule_on_immediate')
  const old = await createAccount(db(), OWNER, { name: 'Just closed', behavior: 'payment' })
  await closeAccount(db(), OWNER, old.id, day('2026-01-31'))
  await refused({ accountId: old.id }, 'account_closed')

  const card = await createCard(db(), OWNER, deferred())
  await assert.rejects(createCard(db(), OWNER, deferred()), refusal('card_exists'))
  await buy(card.id, '2026-09-26', '20')
  await assert.rejects(
    editCard(db(), OWNER, card.id, { accountId: ids.other }, NOTHING),
    refusal('card_in_use'),
  )
  await assert.rejects(deleteCard(db(), OWNER, card.id, NOTHING), refusal('card_in_use'))

  const unused = await createCard(db(), OWNER, immediate({ name: 'Spare' }))
  await deleteCard(db(), OWNER, unused.id, NOTHING)
  assert.deepEqual(
    (await listCards(db(), OWNER, day('2026-09-26'))).map((c) => c.name),
    ['Gold'],
  )
})
