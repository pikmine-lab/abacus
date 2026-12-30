import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { type CardEdit, type CardInput, createCard, deleteCard, editCard, listCards } from './cards.ts'
import { cardOf } from './rows.ts'
import { placeOnCard } from './statements.ts'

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
