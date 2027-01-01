import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { type CalendarDate, currency, type Rate } from '@abacus/kernel'
import { closeDb, db, type Executor, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { type CardInput, createCard, editCard } from './cards.ts'
import {
  correctionRateNeeds,
  correctMovement,
  declareMovement,
  deleteMovement,
  getMovements,
  holdMovements,
  type MovementEdit,
  type MovementInput,
  type RateLookup,
  rateNeedsOf,
  recordMovement,
  settledMovements,
} from './movements.ts'
import { cardStatements, confirmStatement } from './statements.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'movements-owner'
const STRANGER = 'movements-stranger'
const USERS = [OWNER, STRANGER]

async function emptyMovements(): Promise<void> {
  await db()`delete from ledger.movement where user_id in ${db()(USERS)}`
  await db()`delete from ledger.card where user_id in ${db()(USERS)}`
}

async function empty(): Promise<void> {
  await emptyMovements()
  for (const table of ['balance_check', 'category', 'actor', 'account'])
    await db()`delete from ledger.${db()(table)} where user_id in ${db()(USERS)}`
  await db()`delete from auth_user where id in ${db()(USERS)}`
}

const ids = {
  checking: '',
  savings: '',
  closed: '',
  shop: '',
  employer: '',
  groceries: '',
  theirAccount: '',
  theirActor: '',
  theirCategory: '',
}

before(async () => {
  await empty()
  for (const id of USERS)
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  const add = async (table: string, row: Record<string, string>) => {
    const [added] = await db()<[{ id: string }]>`
      insert into ledger.${db()(table)} ${db()({ userId: OWNER, ...row })} returning id
    `
    return added.id
  }
  ids.checking = await add('account', { name: 'Checking', behavior: 'payment' })
  ids.savings = await add('account', { name: 'Savings', behavior: 'savings' })
  ids.closed = await add('account', { name: 'Old', behavior: 'payment', closedOn: '2026-01-31' })
  ids.shop = await add('actor', { name: 'Shop' })
  ids.employer = await add('actor', { name: 'Employer' })
  ids.groceries = await add('category', { name: 'Groceries' })
  ids.theirAccount = await add('account', { userId: STRANGER, name: 'Checking', behavior: 'payment' })
  ids.theirActor = await add('actor', { userId: STRANGER, name: 'Their shop' })
  ids.theirCategory = await add('category', { userId: STRANGER, name: 'Groceries' })
})
beforeEach(emptyMovements)
after(async () => {
  await empty()
  await closeDb()
})

const day = (raw: string) => raw as CalendarDate
const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

type Over = Partial<MovementInput>
const expense = (over: Over = {}): MovementInput => ({
  happenedOn: day('2026-09-10'),
  amount: '20',
  sourceAccountId: ids.checking,
  targetActorId: ids.shop,
  ...over,
})
const income = (over: Over = {}): MovementInput => ({
  happenedOn: day('2026-09-10'),
  amount: '20',
  sourceActorId: ids.employer,
  targetAccountId: ids.checking,
  ...over,
})
const transfer = (over: Over = {}): MovementInput => ({
  happenedOn: day('2026-09-10'),
  amount: '20',
  sourceAccountId: ids.checking,
  targetAccountId: ids.savings,
  ...over,
})
const TO_TRANSFER = () => ({ targetActorId: null, targetAccountId: ids.savings })

/** One dollar in euros, whatever the day, and every day it was asked for. */
function dollarAt(value: string): { rates: RateLookup; asked: string[] } {
  const asked: string[] = []
  const rates = (code: string, on: string): Rate => {
    asked.push(`${code} ${on}`)
    return { from: currency(code), to: currency('EUR'), value, on: day(on) }
  }
  return { rates, asked }
}

const declare = (input: MovementInput, rates?: RateLookup) => declareMovement(db(), OWNER, input, rates)
const correct = (id: string, input: MovementEdit, rates?: RateLookup) =>
  correctMovement(db(), OWNER, id, input, rates)

const immediateCard = (over: Partial<CardInput> = {}) =>
  createCard(db(), OWNER, {
    name: 'Blue',
    accountId: ids.checking,
    expiryMonth: '2029-09',
    debitMode: 'immediate',
    ...over,
  })
/** Cut off on the 25th, debited on the last working day of the month. */
const deferredCard = (over: Partial<CardInput> = {}) =>
  immediateCard({
    name: 'Gold',
    debitMode: 'deferred',
    statementDay: 25,
    statementShift: 'none',
    debitDay: 31,
    debitShift: 'previous',
    ...over,
  })

/** Refused as declared, and as what a valid movement is corrected into, which then stays as it was. */
async function refusedBothWays(
  code: RefusalCode,
  from: MovementInput,
  wrong: MovementEdit,
  rates?: RateLookup,
) {
  const merged = Object.entries({ ...from, ...wrong }).filter(([, value]) => value !== null)
  await assert.rejects(declare(Object.fromEntries(merged) as unknown as MovementInput, rates), refusal(code))
  const movement = await declare(from)
  await assert.rejects(correct(movement.id, wrong, rates), refusal(code))
  assert.deepEqual(await getMovements(db(), OWNER, [movement.id]), [movement])
}

test('derives the movement kind from its endpoints', async () => {
  assert.equal((await declare(transfer())).kind, 'transfer')
  assert.equal((await declare(expense())).kind, 'expense')
  assert.equal((await declare(income())).kind, 'income')
})

test('a movement is given back as it was declared, whole', async () => {
  const { id, ...movement } = await declare(
    expense({ categoryId: ids.groceries, note: 'bread', accrualMonth: '2026-08', ghost: true }),
  )
  assert.ok(id)
  assert.deepEqual(movement, {
    userId: OWNER,
    happenedOn: '2026-09-10',
    amount: '20.00',
    currency: 'EUR',
    sourceAccountId: ids.checking,
    sourceActorId: null,
    targetAccountId: null,
    targetActorId: ids.shop,
    kind: 'expense',
    categoryId: ids.groceries,
    note: 'bread',
    balanceCheckId: null,
    originalAmount: null,
    originalCurrency: null,
    accrualMonth: '2026-08-01',
    countedInMonth: '2026-08-01',
    ghost: true,
    cardId: null,
    purchasedOn: null,
    cardStatementId: null,
    awaitingDebit: false,
  })
})

const BAD_AMOUNTS = ['0', '-1', '0.004', 'NaN', 'Infinity', '1e3', '', '9999999999.995']
for (const amount of BAD_AMOUNTS)
  test(`bad_amount: "${amount}" euros is refused, as the euros of the bank too`, async () => {
    await refusedBothWays('bad_amount', expense(), { amount })
    await refusedBothWays('bad_amount', expense(), { amount: '20', currency: 'USD', eurAmount: amount })
  })

test('bad_amount: what was paid abroad is refused on its own account, whatever its euros', async () => {
  for (const amount of BAD_AMOUNTS)
    await refusedBothWays('bad_amount', expense(), { amount, currency: 'USD', eurAmount: '20' })
})

test('bad_amount: a conversion that leaves less than a cent is refused', async () => {
  const wrong = { amount: '1', currency: 'USD' }
  await refusedBothWays('bad_amount', expense(), wrong, dollarAt('0.0049').rates)
  assert.equal((await declare(expense(wrong), dollarAt('0.005').rates)).amount, '0.01')
})

test('an amount is rounded once, to the cent, half up', async () => {
  for (const [given, kept] of [
    ['0.005', '0.01'],
    ['12.344', '12.34'],
    ['12.345', '12.35'],
    ['9999999999.994', '9999999999.99'],
  ] as const) {
    const movement = await declare(expense({ amount: given }))
    assert.equal(movement.amount, kept)
    assert.equal((await correct((await declare(expense())).id, { amount: given })).amount, kept)
  }
  // 1.005 kept as 1.01 would convert to 101.00: the euros come from what was paid.
  const abroad = await declare(expense({ amount: '1.005', currency: 'USD' }), dollarAt('100').rates)
  assert.deepEqual([abroad.amount, abroad.originalAmount], ['100.50', '1.01'])
})

test('bad_source, bad_target, no_owned_account: one end per side, one of them an account', async () => {
  await refusedBothWays('bad_source', expense(), { sourceActorId: ids.employer })
  await refusedBothWays('bad_source', expense(), { sourceAccountId: null })
  await refusedBothWays('bad_target', expense(), { targetAccountId: ids.savings })
  await refusedBothWays('bad_target', expense(), { targetActorId: null })
  await refusedBothWays('no_owned_account', expense(), { sourceAccountId: null, sourceActorId: ids.employer })
})

test('rejects a categorized transfer and a movement on a closed account', async () => {
  await refusedBothWays('transfer_has_no_category', transfer(), { categoryId: ids.groceries })
  await refusedBothWays('account_closed', expense(), {
    happenedOn: day('2026-02-01'),
    sourceAccountId: ids.closed,
  })
  await refusedBothWays('account_closed', income(), {
    happenedOn: day('2026-02-01'),
    targetAccountId: ids.closed,
  })
  // Its last day is still one of its days.
  await declare(expense({ happenedOn: day('2026-01-31'), sourceAccountId: ids.closed }))
})

test('scopes every reference to the user', async () => {
  await refusedBothWays('actor_not_found', expense(), { targetActorId: ids.theirActor })
  await refusedBothWays('actor_not_found', income(), { sourceActorId: ids.theirActor })
  await refusedBothWays('account_not_found', expense(), { sourceAccountId: ids.theirAccount })
  await refusedBothWays('account_not_found', income(), { targetAccountId: ids.theirAccount })
  await refusedBothWays('category_not_found', expense(), { categoryId: ids.theirCategory })
  const theirs = await createCard(db(), STRANGER, {
    name: 'Blue',
    accountId: ids.theirAccount,
    expiryMonth: '2029-09',
    debitMode: 'immediate',
  })
  await refusedBothWays('card_not_found', expense(), { cardId: theirs.id })
})

test('an internal transfer cannot be a ghost, and drops the flag when it becomes one', async () => {
  await refusedBothWays('transfer_is_never_ghost', transfer(), { ghost: true })

  // Declared as an expense by mistake: the flag goes with the nature it had.
  const movement = await declare(expense({ ghost: true }))
  const fixed = await correct(movement.id, TO_TRANSFER())
  assert.equal(fixed.kind, 'transfer')
  assert.equal(fixed.ghost, false)
})

test('an expense that becomes a transfer drops its month, its original and its card', async () => {
  const card = await deferredCard()
  const movement = await declare(
    expense({ accrualMonth: '2026-08', cardId: card.id, currency: 'USD' }),
    dollarAt('0.9').rates,
  )
  const { id, ...fixed } = await correct(movement.id, TO_TRANSFER())
  const { id: _, ...declared } = await declare(transfer({ amount: '18' }))
  assert.equal(id, movement.id)
  assert.deepEqual(fixed, declared)
  assert.deepEqual(await cardStatements(db(), OWNER, card.id), [])
})

test('what a transfer never carries is refused when it is given with the correction that makes it one', async () => {
  const card = await immediateCard()
  const movement = await declare(expense())
  for (const [code, given] of [
    ['transfer_is_never_ghost', { ghost: true }],
    ['transfer_has_no_accrual', { accrualMonth: '2026-08' }],
    ['transfer_has_no_card', { cardId: card.id }],
    ['transfer_stays_eur', { currency: 'USD', eurAmount: '18' }],
  ] as const)
    await assert.rejects(correct(movement.id, { ...TO_TRANSFER(), ...given }), refusal(code), code)
  // The category was put there by the person: it is theirs to clear.
  const filed = await declare(expense({ categoryId: ids.groceries }))
  await assert.rejects(correct(filed.id, TO_TRANSFER()), refusal('transfer_has_no_category'))
  const moved = await correct(filed.id, { ...TO_TRANSFER(), categoryId: null })
  assert.deepEqual([moved.kind, moved.categoryId], ['transfer', null])
})

test('correcting a date moves an unattached movement and leaves an attached one', async () => {
  const august30 = day('2026-08-30')
  const plain = await declare(expense({ happenedOn: august30 }))
  const attached = await declare(expense({ happenedOn: august30, accrualMonth: '2026-09' }))

  const movedPlain = await correct(plain.id, { happenedOn: day('2026-09-03') })
  assert.equal(movedPlain.accrualMonth, null)
  assert.equal(movedPlain.countedInMonth, '2026-09-01')

  const movedAttached = await correct(attached.id, { happenedOn: day('2026-09-03') })
  assert.equal(movedAttached.accrualMonth, '2026-09-01')

  // And correcting it back to August leaves September in place: what was
  // stated on purpose survives a date fix.
  const backInAugust = await correct(attached.id, { happenedOn: august30 })
  assert.equal(backInAugust.accrualMonth, '2026-09-01')
  assert.equal(backInAugust.countedInMonth, '2026-09-01')
})

test('an attachment is dropped by passing null, and the movement follows its date again', async () => {
  const movement = await declare(expense({ happenedOn: day('2026-08-30'), accrualMonth: '2026-09' }))
  const detached = await correct(movement.id, { accrualMonth: null })
  assert.equal(detached.accrualMonth, null)
  assert.equal(detached.countedInMonth, '2026-08-01')
})

test('a month ahead is accepted, an internal transfer is not attachable', async () => {
  // Tickets bought in August for a trip in December.
  const ahead = await declare(expense({ happenedOn: day('2026-08-12'), accrualMonth: '2026-12' }))
  assert.equal(ahead.accrualMonth, '2026-12-01')
  await refusedBothWays('transfer_has_no_accrual', transfer(), { accrualMonth: '2026-09' })
  await refusedBothWays('bad_month', expense(), { accrualMonth: 'décembre' })
})

test('bad_month: a month is kept as its first day, and must exist', async () => {
  const movement = await declare(expense({ accrualMonth: '2026-08-17' }))
  assert.equal(movement.accrualMonth, '2026-08-01')
  assert.equal((await correct(movement.id, { accrualMonth: '2026-07-31' })).accrualMonth, '2026-07-01')
  await refusedBothWays('bad_month', expense(), { accrualMonth: '2026-13' })
})

test('an original is foreign, and kept with its currency or not at all', async () => {
  const abroad = await declare(expense({ currency: 'usd', eurAmount: '18' }))
  assert.deepEqual(
    [abroad.amount, abroad.currency, abroad.originalAmount, abroad.originalCurrency],
    ['18.00', 'EUR', '20.00', 'USD'],
  )
  for (const code of ['EUR', 'eur']) {
    const inEuros = await declare(expense({ currency: code }))
    assert.deepEqual([inEuros.originalAmount, inEuros.originalCurrency], [null, null])
  }
  await refusedBothWays('needless_eur_amount', expense(), { eurAmount: '18' })
  await refusedBothWays('needless_eur_amount', expense(), { currency: 'EUR', eurAmount: '18' })
  await refusedBothWays('transfer_stays_eur', transfer(), { currency: 'USD', eurAmount: '18' })
  for (const code of ['US', 'dollars', '']) {
    await refusedBothWays('bad_currency', expense(), { currency: code, eurAmount: '18' })
    await refusedBothWays('bad_currency', expense(), { currency: code })
    // Asking what to read refuses nothing: the gesture says what is wrong.
    assert.equal(rateNeedsOf(expense({ currency: code })).length, 1)
  }
})

test('a correction moves the euros alone, states the paid side again, or drops it', async () => {
  const { id } = await declare(expense({ currency: 'USD', eurAmount: '18' }))
  const sides = async (input: MovementEdit, rates?: RateLookup) => {
    const { amount, originalAmount, originalCurrency } = await correct(id, input, rates)
    return [amount, originalAmount, originalCurrency]
  }
  assert.deepEqual(await sides({ amount: '19' }), ['19.00', '20.00', 'USD'])
  assert.deepEqual(await sides({ note: 'shoes' }), ['19.00', '20.00', 'USD'])
  // The stored original is what the euros are the counter-value of.
  assert.deepEqual(await sides({ eurAmount: '17' }), ['17.00', '20.00', 'USD'])
  assert.deepEqual(await sides({ currency: 'USD' }, dollarAt('0.5').rates), ['10.00', '20.00', 'USD'])
  assert.deepEqual(await sides({ amount: '30', currency: 'GBP', eurAmount: '35' }), ['35.00', '30.00', 'GBP'])
  assert.deepEqual(await sides({ amount: '12', currency: 'EUR' }), ['12.00', null, null])
})

test('rate_not_read: a rate is asked for the day of the purchase, and never fetched here', async () => {
  const card = await deferredCard()
  const { rates, asked } = dollarAt('0.9')
  const abroad = expense({ currency: 'USD', cardId: card.id })
  const movement = await declare(abroad, rates)
  assert.deepEqual([movement.happenedOn, movement.amount], ['2026-09-30', '18.00'])
  await correct(movement.id, { currency: 'USD' }, rates)
  await correct(movement.id, { currency: 'USD', happenedOn: day('2026-09-12') }, rates)
  assert.deepEqual(asked, ['USD 2026-09-10', 'USD 2026-09-10', 'USD 2026-09-12'])

  await assert.rejects(declare(abroad), refusal('rate_not_read'))
  await assert.rejects(correct(movement.id, { currency: 'USD' }), refusal('rate_not_read'))
})

test('the rates to read are those the gesture converts at, and no other', async () => {
  const usd = (on: string) => [{ currency: 'USD', on }]
  assert.deepEqual(rateNeedsOf(expense({ currency: 'usd' })), usd('2026-09-10'))
  assert.deepEqual(rateNeedsOf(expense()), [])
  assert.deepEqual(rateNeedsOf(expense({ currency: 'EUR' })), [])
  assert.deepEqual(rateNeedsOf(expense({ currency: 'USD', eurAmount: '18' })), [])
  assert.deepEqual(rateNeedsOf(transfer({ currency: 'USD' })), [])

  const card = await deferredCard()
  const { id } = await declare(expense({ cardId: card.id }))
  const needs = (input: MovementEdit, userId = OWNER) => correctionRateNeeds(db(), userId, id, input)
  assert.deepEqual(await needs({ currency: 'USD' }), usd('2026-09-10'))
  assert.deepEqual(await needs({ currency: 'USD', happenedOn: day('2026-09-12') }), usd('2026-09-12'))
  assert.deepEqual(await needs({ amount: '30' }), [])
  assert.deepEqual(await needs({ currency: 'EUR' }), [])
  assert.deepEqual(await needs({ currency: 'USD', eurAmount: '18' }), [])
  assert.deepEqual(await needs({ currency: 'USD', ...TO_TRANSFER() }), [])
  // Who does not see the movement is told nothing here: the correction refuses it.
  assert.deepEqual(await needs({ currency: 'USD' }, STRANGER), [])
})

test('an immediate card dates the purchase on its day', async () => {
  const card = await immediateCard()
  const movement = await declare(expense({ happenedOn: day('2026-09-26'), cardId: card.id }))
  assert.equal(movement.happenedOn, '2026-09-26')
  assert.equal(movement.purchasedOn, null)
  assert.equal(movement.cardStatementId, null)
  assert.equal(movement.cardId, card.id)
})

test('a deferred purchase carries its day, its statement and its card together, and is never debited before', async () => {
  const card = await deferredCard()
  for (const [bought, debited] of [
    ['2026-09-24', '2026-09-30'],
    ['2026-09-25', '2026-09-30'],
    ['2026-09-26', '2026-10-30'],
  ] as const)
    for (const way of [expense, income]) {
      const movement = await declare(way({ happenedOn: day(bought), cardId: card.id }))
      assert.deepEqual([movement.purchasedOn, movement.happenedOn], [bought, debited])
      assert.equal(movement.cardId, card.id)
      assert.ok(movement.cardStatementId)
      assert.equal(movement.awaitingDebit, true)
    }
  // Its statement already debited, a purchase declared late is in the balance.
  const [october, september] = await cardStatements(db(), OWNER, card.id)
  assert.equal(october?.cutOffOn, '2026-10-25')
  await confirmStatement(db(), OWNER, september?.id ?? '', day('2026-09-28'), day('2026-12-01'))
  const late = await declare(expense({ happenedOn: day('2026-09-24'), cardId: card.id }))
  assert.deepEqual([late.happenedOn, late.awaitingDebit], ['2026-09-28', false])
})

test('a card only pays from its own account, never a transfer, and not after it expired', async () => {
  const card = await deferredCard()
  await refusedBothWays('card_other_account', expense(), { sourceAccountId: ids.savings, cardId: card.id })
  await refusedBothWays('card_other_account', income(), { targetAccountId: ids.savings, cardId: card.id })
  await refusedBothWays('transfer_has_no_card', transfer(), { cardId: card.id })
  await refusedBothWays('card_expired', expense(), { happenedOn: day('2029-10-01'), cardId: card.id })
  await declare(expense({ happenedOn: day('2029-09-30'), cardId: card.id }))
})

test('a correction re-dates a purchase only when its day or its card changes', async () => {
  const card = await deferredCard()
  const purchase = await declare(expense({ happenedOn: day('2026-09-20'), cardId: card.id }))
  assert.equal(purchase.happenedOn, '2026-09-30')

  const moved = await correct(purchase.id, { happenedOn: day('2026-09-26') })
  assert.equal(moved.purchasedOn, '2026-09-26')
  assert.equal(moved.happenedOn, '2026-10-30')

  const noted = await correct(purchase.id, { note: 'shoes' })
  assert.equal(noted.happenedOn, '2026-10-30')

  // Debited directly after all: back on the day it happened.
  const direct = await correct(purchase.id, { cardId: null })
  assert.equal(direct.happenedOn, '2026-09-26')
  assert.equal(direct.purchasedOn, null)
  assert.equal(direct.cardId, null)
  assert.equal(direct.cardStatementId, null)
})

test('a purchase already debited keeps its debit when the card is corrected, then the purchase', async () => {
  const card = await deferredCard()
  const purchase = await declare(expense({ cardId: card.id }))
  await confirmStatement(db(), OWNER, purchase.cardStatementId ?? '', day('2026-09-29'), day('2026-12-01'))
  await editCard(db(), OWNER, card.id, { statementDay: 5, debitDay: 10 }, { commitments: 0 })

  // A form sends the day and the card back unchanged.
  const same = await correct(purchase.id, { happenedOn: day('2026-09-10'), cardId: card.id, amount: '21' })
  assert.deepEqual(same, { ...purchase, amount: '21.00', happenedOn: '2026-09-29', awaitingDebit: false })
  const moved = await correct(purchase.id, { happenedOn: day('2026-09-11') })
  assert.deepEqual([moved.purchasedOn, moved.happenedOn], ['2026-09-11', '2026-10-09'])

  // The card dropping its schedule does not date the purchase again either.
  await confirmStatement(db(), OWNER, moved.cardStatementId ?? '', day('2026-10-12'), day('2026-12-01'))
  await editCard(db(), OWNER, card.id, { debitMode: 'immediate' }, { commitments: 0 })
  assert.equal((await correct(purchase.id, { note: 'shoes' })).happenedOn, '2026-10-12')
})

test('a statement left with no purchase goes', async () => {
  const card = await deferredCard()
  const purchase = await declare(expense({ happenedOn: day('2026-09-20'), cardId: card.id }))
  await correct(purchase.id, { happenedOn: day('2026-09-27') })
  const cutOffs = async () => (await cardStatements(db(), OWNER, card.id)).map((s) => s.cutOffOn)
  assert.deepEqual(await cutOffs(), ['2026-10-25'])

  // Another purchase holds it.
  const other = await declare(expense({ happenedOn: day('2026-09-28'), cardId: card.id }))
  await deleteMovement(db(), OWNER, purchase.id)
  assert.deepEqual(await cutOffs(), ['2026-10-25'])
  await deleteMovement(db(), OWNER, other.id)
  assert.deepEqual(await cutOffs(), [])
})

/** What `second` gives, started once `first` has written, and before `then` and the commit. */
async function meanwhile<T>(
  first: (tx: Executor) => Promise<unknown>,
  second: (tx: Executor) => Promise<T>,
  then: (tx: Executor) => Promise<unknown> = async () => {},
): Promise<T> {
  let started: Promise<T> | undefined
  await inTransaction(async (tx) => {
    await first(tx)
    started = inTransaction(second)
    // Awaited below: until then, a failure of the first one is the one to report.
    started.catch(() => {})
    await wait(100)
    await then(tx)
  })
  return (await started) ?? assert.fail('the second gesture never started')
}

for (const to of ['no card', 'another card'])
  test(`a correction made while a purchase goes to ${to} keeps what the other one said`, async () => {
    const gold = await deferredCard()
    const other = await deferredCard({ name: 'Other', debitDay: 5, debitShift: 'none' })
    const cardId = to === 'no card' ? null : other.id
    const { id } = await declareMovement(db(), OWNER, expense({ cardId: gold.id }))
    const noted = await meanwhile(
      (tx) => correctMovement(tx, OWNER, id, { cardId }),
      (tx) => correctMovement(tx, OWNER, id, { note: 'lunch' }),
    )
    assert.deepEqual([noted.cardId, noted.note], [cardId, 'lunch'])
    // Off any card it counts on its own day; on one, it sits on a statement of that card.
    assert.deepEqual(
      [noted.happenedOn, noted.purchasedOn, noted.cardStatementId !== null],
      cardId === null ? ['2026-09-10', null, false] : ['2026-10-05', '2026-09-10', true],
    )
    assert.equal((await cardStatements(db(), OWNER, gold.id)).length, 0)
  })

test('a schedule corrected while the day of a purchase is keeps that day', async () => {
  const card = await deferredCard()
  const { id } = await declareMovement(db(), OWNER, expense({ cardId: card.id }))
  await meanwhile(
    (tx) => correctMovement(tx, OWNER, id, { happenedOn: day('2026-09-12') }),
    (tx) => editCard(tx, OWNER, card.id, { debitDay: 5, debitShift: 'none' }, { commitments: 0 }),
  )
  const [moved] = await getMovements(db(), OWNER, [id])
  assert.deepEqual([moved?.purchasedOn, moved?.happenedOn], ['2026-09-12', '2026-10-05'])
})

const AT_ONCE: [
  string,
  (cardId: string, statementId: string) => (tx: Executor) => Promise<unknown>,
  string,
][] = [
  [
    'a debit stated',
    (_, statementId) => (tx) =>
      confirmStatement(tx, OWNER, statementId, day('2026-09-28'), day('2026-12-01')),
    '2026-09-28',
  ],
  [
    'a schedule corrected',
    (cardId) => (tx) => editCard(tx, OWNER, cardId, { debitDay: 5, debitShift: 'none' }, { commitments: 0 }),
    '2026-10-05',
  ],
]
for (const [what, gesture, debit] of AT_ONCE)
  test(`${what} while a purchase is corrected waits for it, and neither blocks the other`, async () => {
    const card = await deferredCard()
    const purchase = await declareMovement(db(), OWNER, expense({ cardId: card.id }))
    await meanwhile(
      (tx) => correctMovement(tx, OWNER, purchase.id, { note: 'lunch' }),
      gesture(card.id, purchase.cardStatementId ?? assert.fail('no statement')),
      // Its new day asks for the statement that the other gesture writes to.
      (tx) => correctMovement(tx, OWNER, purchase.id, { happenedOn: day('2026-09-11') }),
    )
    const [corrected] = await getMovements(db(), OWNER, [purchase.id])
    assert.deepEqual([corrected?.purchasedOn, corrected?.happenedOn], ['2026-09-11', debit])
  })

test('a correction keeps what it does not name, clears what it nulls, and leaves the check it settles', async () => {
  const [check] = await db()<[{ id: string }]>`
    insert into ledger.balance_check (user_id, account_id, checked_on, declared_balance, computed_balance)
    values (${OWNER}, ${ids.checking}, '2026-09-10', 0, 0) returning id
  `
  const settling = await recordMovement(
    db(),
    OWNER,
    expense({ categoryId: ids.groceries, note: 'bread', ghost: true }),
    { balanceCheckId: check.id },
  )
  assert.equal(settling.balanceCheckId, check.id)
  assert.deepEqual(await correct(settling.id, {}), settling)
  assert.deepEqual(await correct(settling.id, { categoryId: null, note: null, ghost: false }), {
    ...settling,
    categoryId: null,
    note: null,
    ghost: false,
  })
})

test('movement_not_found: the movement of someone else is neither read, corrected nor deleted', async () => {
  const movement = await declare(expense())
  assert.deepEqual(await getMovements(db(), STRANGER, [movement.id]), [])
  await assert.rejects(
    correctMovement(db(), STRANGER, movement.id, { note: 'mine' }),
    refusal('movement_not_found'),
  )
  await assert.rejects(deleteMovement(db(), STRANGER, movement.id), refusal('movement_not_found'))
  assert.deepEqual(await getMovements(db(), OWNER, [movement.id]), [movement])
  await deleteMovement(db(), OWNER, movement.id)
  await assert.rejects(deleteMovement(db(), OWNER, movement.id), refusal('movement_not_found'))
})

test('movements are read in the order they are asked for', async () => {
  const first = await declare(expense())
  const second = await declare(income())
  const third = await declare(transfer())
  const asked = [third.id, first.id, '00000000-0000-0000-0000-000000000000', second.id]
  assert.deepEqual(await getMovements(db(), OWNER, asked), [third, first, second])
  assert.deepEqual(await getMovements(db(), OWNER, []), [])
})

/** Says when a movement was entered, to the microsecond. */
const enteredAt = (id: string, at: string) =>
  db()`update ledger.movement set created_at = ${at}::text::timestamptz where id = ${id}`

test('settled movements come in the order they were paid: the day of the purchase, then the entry, then the id', async () => {
  const card = await deferredCard()
  const bought = await declare(expense({ happenedOn: day('2026-09-09'), cardId: card.id }))
  // Entered a microsecond apart, which a JavaScript date does not tell: their ids say the opposite.
  const received = await declare(income({ amount: '1', ghost: true }))
  const pair = [received, await declare(expense())].toSorted((a, b) => (a.id < b.id ? 1 : -1))
  const [first, second] = [pair[0]!, pair[1]!]
  await enteredAt(first.id, '2026-09-10 08:00:00.000001+00')
  await enteredAt(second.id, '2026-09-10 08:00:00.000002+00')
  const twins = [await declare(expense()), await declare(transfer())]
  for (const { id } of twins) await enteredAt(id, '2026-09-10 09:00:00+00')
  const [low, high] = twins.toSorted((a, b) => (a.id < b.id ? -1 : 1))

  const settled = await settledMovements(
    db(),
    OWNER,
    [high, second, low, first, bought].map((m) => m!.id),
  )
  assert.deepEqual(
    settled.map(({ id, landed }) => [id, landed]),
    [
      // Paid first, and the last to reach the account, on the debit of its statement.
      [bought.id, 5],
      [first.id, 1],
      [second.id, 2],
      [low!.id, 3],
      [high!.id, 4],
    ],
  )
  assert.deepEqual(settled[0], {
    id: bought.id,
    kind: 'expense',
    amount: '20.00',
    ghost: false,
    happenedOn: '2026-09-30',
    paidOn: '2026-09-09',
    landed: 5,
  })
  assert.deepEqual(
    settled.find(({ id }) => id === received.id),
    {
      id: received.id,
      kind: 'income',
      amount: '1.00',
      ghost: true,
      happenedOn: '2026-09-10',
      paidOn: '2026-09-10',
      landed: received === first ? 1 : 2,
    },
  )
})

test('a settled movement that is missing or of someone else is left out', async () => {
  const mine = await declare(expense())
  const asked = [mine.id, '00000000-0000-0000-0000-000000000000']
  assert.deepEqual(
    (await settledMovements(db(), OWNER, asked)).map(({ id }) => id),
    [mine.id],
  )
  assert.deepEqual(await settledMovements(db(), STRANGER, asked), [])
  assert.deepEqual(await settledMovements(db(), OWNER, []), [])
})

test('movements held are corrected by nobody until the transaction ends, and can still be pointed at', async () => {
  const { id } = await declareMovement(db(), OWNER, expense())
  const order: string[] = []
  const corrected = await meanwhile(
    (tx) => holdMovements(tx, OWNER, [id, null, undefined, '00000000-0000-0000-0000-000000000000']),
    async (tx) => {
      const movement = await correctMovement(tx, OWNER, id, { note: 'lunch' })
      order.push('corrected')
      return movement
    },
    async () => {
      // What a foreign key takes on the movement it points at.
      await inTransaction((tx) => tx`select from ledger.movement where id = ${id} for key share nowait`)
      order.push('released')
    },
  )
  assert.deepEqual([order, corrected.note], [['released', 'corrected'], 'lunch'])
})

test('movements are held by ascending id, whatever order they are named in, and only those of the person', async () => {
  const made = [await declare(expense()), await declare(expense())]
  const [low, high] = made.map(({ id }) => id).toSorted()
  await meanwhile(
    (tx) => holdMovements(tx, OWNER, [low]),
    async (tx) => {
      await holdMovements(tx, OWNER, [high, low])
      return 'both held'
    },
    // Were the other gesture holding it already, each would wait for the other.
    (tx) => holdMovements(tx, OWNER, [high]),
  )
  await inTransaction(async (tx) => {
    await holdMovements(tx, STRANGER, [low])
    await holdMovements(tx, OWNER, [])
    await inTransaction((other) => other`select from ledger.movement where id = ${low!} for update nowait`)
  })
})

test('a movement held to be deleted waits for whoever points at it, and keeps anyone else from doing so', async () => {
  const { id } = await declareMovement(db(), OWNER, expense())
  const held = (tx: Executor) => holdMovements(tx, OWNER, [id], { toDelete: true })
  // What a foreign key takes on the movement it points at.
  const pointed = (tx: Executor) => tx`select from ledger.movement where id = ${id} for key share`
  for (const [first, second] of [
    [pointed, held],
    [held, pointed],
  ] as const) {
    const order: string[] = []
    await meanwhile(
      first,
      async (tx) => {
        await second(tx)
        return order.push('second')
      },
      async () => order.push('first over'),
    )
    assert.deepEqual(order, ['first over', 'second'])
  }
})
