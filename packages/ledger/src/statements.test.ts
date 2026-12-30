import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { addDays, type CalendarDate } from '@abacus/kernel'
import { closeDb, db, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { createCard } from './cards.ts'
import type { Card } from './rows.ts'
import { cardStatements, confirmStatement, dropEmptyStatements, placeOnCard } from './statements.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'statements-owner'
const STRANGER = 'statements-stranger'

async function emptyCards(): Promise<void> {
  await db()`delete from ledger.movement where user_id = ${OWNER}`
  await db()`delete from ledger.card where user_id = ${OWNER}`
}

async function empty(): Promise<void> {
  await emptyCards()
  await db()`delete from ledger.account where user_id = ${OWNER}`
  await db()`delete from ledger.actor where user_id = ${OWNER}`
  await db()`delete from auth_user where id in (${OWNER}, ${STRANGER})`
}

const ids = { checking: '', shop: '' }
let card: Card

before(async () => {
  await empty()
  for (const id of [OWNER, STRANGER])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  const [account] = await db()<[{ id: string }]>`
    insert into ledger.account (user_id, name, behavior) values (${OWNER}, 'Checking', 'payment') returning id
  `
  const [shop] = await db()<[{ id: string }]>`
    insert into ledger.actor (user_id, name) values (${OWNER}, 'Shop') returning id
  `
  ids.checking = account.id
  ids.shop = shop.id
})
beforeEach(async () => {
  await emptyCards()
  card = await createCard(db(), OWNER, {
    name: 'Gold',
    accountId: ids.checking,
    expiryMonth: '2029-09',
    debitMode: 'deferred',
    statementDay: 25,
    statementShift: 'none',
    debitDay: 31,
    debitShift: 'none',
  })
})
after(async () => {
  await empty()
  await closeDb()
})

const day = (raw: string) => raw as CalendarDate
const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

/** Buys something for `amount` on a day, and gives the statement it sits on. */
async function buy(on: string, amount: string): Promise<string> {
  const { statementId, purchasedOn, happenedOn } = await placeOnCard(db(), card, day(on))
  await db()`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id,
                                 card_id, purchased_on, card_statement_id)
    values (${OWNER}, ${happenedOn}, ${amount}, ${ids.checking}, ${ids.shop},
            ${card.id}, ${purchasedOn}, ${statementId})
  `
  return statementId ?? assert.fail('no statement')
}

const datesOf = async (statementId: string) =>
  (
    await db()<{ happenedOn: string }[]>`
      select happened_on from ledger.movement where card_statement_id = ${statementId}
    `
  ).map(({ happenedOn }) => happenedOn)

test('statement_debit_before_cut_off, statement_debit_ahead: a debit is stated from the cut-off to today', async () => {
  const id = await buy('2026-03-10', '12.50')
  await buy('2026-03-20', '7.50')
  const [cutOff, today] = [day('2026-03-25'), day('2026-04-02')]
  const state = (on: CalendarDate | null) => confirmStatement(db(), OWNER, id, on, today)

  await assert.rejects(state(addDays(cutOff, -1)), refusal('statement_debit_before_cut_off'))
  await assert.rejects(state(addDays(today, 1)), refusal('statement_debit_ahead'))
  assert.deepEqual(await datesOf(id), ['2026-03-31', '2026-03-31'])

  for (const on of [cutOff, today]) {
    assert.deepEqual(await state(on), {
      id,
      cardId: card.id,
      cutOffOn: cutOff,
      dueOn: '2026-03-31',
      debitedOn: on,
      amount: '20.00',
      purchases: 2,
    })
    assert.deepEqual(await datesOf(id), [on, on])
  }
  assert.equal((await state(null)).debitedOn, null)
  assert.deepEqual(await datesOf(id), ['2026-03-31', '2026-03-31'])
})

test('statement_not_found: the statements of someone else are neither read nor stated', async () => {
  const id = await buy('2026-03-10', '12.50')
  await assert.rejects(
    confirmStatement(db(), STRANGER, id, day('2026-03-31'), day('2026-04-02')),
    refusal('statement_not_found'),
  )
  assert.deepEqual(await cardStatements(db(), STRANGER, card.id), [])
  assert.deepEqual(
    (await cardStatements(db(), OWNER, card.id)).map((statement) => statement.debitedOn),
    [null],
  )
})

test('a purchase joins the statement of its cycle, dated on the debit stated, else on the one expected', async () => {
  const id = await buy('2026-03-10', '1')
  assert.deepEqual(await placeOnCard(db(), card, day('2026-03-25')), {
    statementId: id,
    purchasedOn: '2026-03-25',
    happenedOn: '2026-03-31',
  })
  await confirmStatement(db(), OWNER, id, day('2026-04-01'), day('2026-04-02'))
  // The schedule changed since: the day the bank gave holds.
  assert.deepEqual(await placeOnCard(db(), { ...card, debitDay: 28 }, day('2026-03-24')), {
    statementId: id,
    purchasedOn: '2026-03-24',
    happenedOn: '2026-04-01',
  })
  assert.equal((await cardStatements(db(), OWNER, card.id))[0]?.dueOn, '2026-03-31')
})

test('only the statements left empty go', async () => {
  const kept = await buy('2026-03-10', '1')
  await placeOnCard(db(), card, day('2026-05-10'))
  await dropEmptyStatements(db(), card.id)
  assert.deepEqual(
    (await cardStatements(db(), OWNER, card.id)).map((statement) => statement.id),
    [kept],
  )
})
