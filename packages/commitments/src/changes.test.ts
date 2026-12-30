import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { type CalendarDate, currency } from '@abacus/kernel'
import type { RateLookup } from '@abacus/ledger'
import { closeDb, db, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type CommitmentEdit,
  cancelCommitment,
  changeAmount,
  editCommitment,
  moveAccount,
  priceRateNeeds,
  setJudgment,
} from './changes.ts'
import { type Commitment, commitmentOf } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'changes-owner'
const STRANGER = 'changes-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const JOINT = id(2)
const BROKER = id(3)
const OTHER_BROKER = id(4)
const CLOSED_BROKER = id(5)
const SHOP = id(6)
const LANDLORD = id(7)
const HOUSING = id(8)
const CARD = id(9)
const JOINT_CARD = id(10)
const THEIR_ACCOUNT = id(11)
const THEIR_BROKER = id(12)
const THEIR_SHOP = id(13)
const THEIR_CATEGORY = id(14)
const THEIR_CARD = id(15)
const RENT = id(21)
const SALARY = id(22)
const SOFA = id(23)
const PLAN = id(24)
const NOTHING = id(99)

const day = (text: string) => text as CalendarDate
const TODAY = day('2026-03-15')

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}

beforeEach(async () => {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior, closed_on) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment', null), ('${JOINT}', '${OWNER}', 'Joint', 'payment', null),
        ('${BROKER}', '${OWNER}', 'Broker', 'investment', null),
        ('${OTHER_BROKER}', '${OWNER}', 'Other broker', 'investment', null),
        ('${CLOSED_BROKER}', '${OWNER}', 'Old broker', 'investment', '2026-01-31'),
        ('${THEIR_ACCOUNT}', '${STRANGER}', 'Everyday', 'payment', null),
        ('${THEIR_BROKER}', '${STRANGER}', 'Broker', 'investment', null);
      insert into ledger.actor (id, user_id, name)
      values ('${SHOP}', '${OWNER}', 'Shop'), ('${LANDLORD}', '${OWNER}', 'Landlord'),
             ('${THEIR_SHOP}', '${STRANGER}', 'Shop');
      insert into ledger.category (id, user_id, name)
      values ('${HOUSING}', '${OWNER}', 'Housing'), ('${THEIR_CATEGORY}', '${STRANGER}', 'Housing');
      insert into ledger.card (id, user_id, name, account_id, expiry_month, debit_mode)
      values ('${CARD}', '${OWNER}', 'Blue', '${CHECKING}', '2028-04-01', 'immediate'),
             ('${JOINT_CARD}', '${OWNER}', 'Red', '${JOINT}', '2028-04-01', 'immediate'),
             ('${THEIR_CARD}', '${STRANGER}', 'Blue', '${THEIR_ACCOUNT}', '2028-04-01', 'immediate');

      insert into commitments.commitment (id, user_id, kind, direction, label, actor_id, account_id, amount, period_unit, next_due_on)
      values ('${RENT}', '${OWNER}', 'subscription', 'outgoing', 'Rent', '${LANDLORD}', '${CHECKING}', 900, 'month', '2026-04-01'),
             ('${SALARY}', '${OWNER}', 'subscription', 'incoming', 'Salary', '${SHOP}', '${CHECKING}', 2000, 'month', '2026-03-31');
      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on,
                                          installments_total, total_amount)
      values ('${SOFA}', '${OWNER}', 'financing', 'Sofa', '${SHOP}', '${CHECKING}', 100, 'month', '2026-04-10', 2, 200);
      insert into commitments.financing_installment (commitment_id, position, due_on, amount)
      values ('${SOFA}', 1, '2026-04-10', 100), ('${SOFA}', 2, '2026-05-10', 100);
      insert into commitments.commitment (id, user_id, kind, label, account_id, amount, period_unit, next_due_on,
                                          target_account_id, target_account_behavior)
      values ('${PLAN}', '${OWNER}', 'investment_plan', 'Index fund', '${CHECKING}', 50, 'month', '2026-04-05',
              '${BROKER}', 'investment');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

/** A dollar at 0.90 €, and no rate for anything else. */
const rates: RateLookup = (code, on) => {
  if (code !== 'USD') throw new Refusal('no_exchange_rate', `No ${code} rate`)
  return { from: currency(code), to: currency('EUR'), value: '0.9', on: day(on) }
}

const edit = (id: string, said: CommitmentEdit) => editCommitment(db(), OWNER, id, said, TODAY)
const judge = (id: string, judgment: 'essential' | 'to_cancel', note?: string) =>
  setJudgment(db(), OWNER, id, judgment, note, TODAY)
const move = (id: string, accountId: string, on = '2026-04-01') =>
  moveAccount(db(), OWNER, id, accountId, day(on), TODAY)
const price = (id: string, amount: string, currency?: string, effectiveOn = '2026-02-01') =>
  changeAmount(
    db(),
    OWNER,
    id,
    { amount, effectiveOn: day(effectiveOn), ...(currency !== undefined && { currency }) },
    TODAY,
    rates,
  )
const cancel = (id: string, on = '2026-03-20') => cancelCommitment(db(), OWNER, id, day(on), TODAY)

const read = (id: string) => commitmentOf(db(), OWNER, id, TODAY)
const events = async (id: string) => [
  ...(await db()`
    select type, occurred_on, amount, currency, note, account_id from commitments.commitment_event
    where commitment_id = ${id} order by created_at
  `),
]
const event = { amount: null, currency: null, note: null, accountId: null }
const stored = async () => ({
  commitments: [...(await db()`select * from commitments.commitment order by id`)],
  events: [...(await db()`select * from commitments.commitment_event order by id`)],
})

/** Refused with that code, and nothing is written. */
async function refuses(code: RefusalCode, gesture: () => Promise<unknown>, what: string = code) {
  const before = await stored()
  await assert.rejects(gesture(), (e: unknown) => e instanceof Refusal && e.code === code, what)
  assert.deepEqual(await stored(), before, `${what}: something was written`)
}

/** Only what is named changed, and it says so. */
async function changes(id: string, said: CommitmentEdit, expected: Partial<Commitment> = said) {
  const before = await read(id)
  assert.deepEqual(await edit(id, said), { ...before, ...expected }, JSON.stringify(said))
}

test('a correction changes what it names and nothing else', async () => {
  await changes(RENT, { label: 'Flat' })
  await changes(RENT, { actorId: SHOP })
  await changes(RENT, { categoryId: HOUSING })
  await changes(RENT, { categoryId: null })
  await changes(RENT, { periodUnit: 'week', periodCount: 4 })
  await changes(RENT, { periodCount: 2 })
  await changes(RENT, { engagedUntil: day('2027-01-31') })
  await changes(RENT, { engagedUntil: null })
  await changes(RENT, { cardId: CARD })
  await changes(RENT, { cardId: null })
  await changes(SOFA, { label: 'Couch', cardId: CARD, engagedUntil: null })
  await changes(SOFA, { cardId: null })
  assert.equal(
    (await db()`select from commitments.financing_installment where commitment_id = ${SOFA}`).length,
    2,
  )
  await changes(PLAN, { label: 'World fund', targetAccountId: OTHER_BROKER, categoryId: null })
  await changes(RENT, {})
  assert.deepEqual(await events(RENT), [])
})

test('what a correction names belongs to the person', async () => {
  await refuses('actor_not_found', () => edit(RENT, { actorId: THEIR_SHOP }))
  await refuses('category_not_found', () => edit(RENT, { categoryId: THEIR_CATEGORY }))
  await refuses('card_not_found', () => edit(RENT, { cardId: THEIR_CARD }))
  await refuses('account_not_found', () => edit(PLAN, { targetAccountId: THEIR_BROKER }))
  await refuses('account_not_found', () => move(RENT, THEIR_ACCOUNT))
  await refuses('account_not_found', () => move(RENT, NOTHING))
})

test('someone else’s commitment is refused as one that does not exist, by every gesture', async () => {
  const on = TODAY
  const gestures = (userId: string, id: string): Record<string, () => Promise<unknown>> => ({
    edit: () => editCommitment(db(), userId, id, { actorId: NOTHING }, TODAY),
    judge: () => setJudgment(db(), userId, id, 'essential', 'x'.repeat(501), TODAY),
    move: () => moveAccount(db(), userId, id, NOTHING, on, TODAY),
    price: () =>
      changeAmount(db(), userId, id, { amount: '0', currency: 'ZZZ', effectiveOn: on }, TODAY, rates),
    cancel: () => cancelCommitment(db(), userId, id, on, TODAY),
  })
  for (const [userId, id] of [
    [STRANGER, RENT],
    [OWNER, NOTHING],
  ] as const)
    for (const [what, gesture] of Object.entries(gestures(userId, id)))
      await refuses('commitment_not_found', gesture, what)
})

test('a commitment keeps to what its kind has', async () => {
  await refuses('financing_has_no_lock_in', () => edit(SOFA, { engagedUntil: day('2027-01-01') }))
  await refuses('placement_has_no_actor', () => edit(PLAN, { actorId: SHOP }))
  // Refused for what it is, whether the category exists or not.
  await refuses('placement_has_no_actor', () => edit(PLAN, { categoryId: NOTHING }))
  await refuses('placement_has_no_actor', () => edit(PLAN, { engagedUntil: day('2027-01-01') }))
  for (const id of [RENT, SALARY, SOFA])
    await refuses('not_a_placement', () => edit(id, { targetAccountId: BROKER }))
})

test('a card is billed an expense, on the account the commitment hits today', async () => {
  await refuses('card_needs_expense', () => edit(SALARY, { cardId: CARD }))
  await refuses('card_needs_expense', () => edit(PLAN, { cardId: CARD }))
  await refuses('card_other_account', () => edit(RENT, { cardId: JOINT_CARD }))
  await move(RENT, JOINT, '2026-03-01')
  await refuses('card_other_account', () => edit(RENT, { cardId: CARD }))
  assert.equal((await edit(RENT, { cardId: JOINT_CARD })).cardId, JOINT_CARD)
})

test('of two faults, the one a correction checks first is said', async () => {
  const wrong = {
    actorId: NOTHING,
    engagedUntil: day('2027-01-01'),
    targetAccountId: NOTHING,
    cardId: NOTHING,
    categoryId: NOTHING,
    periodCount: 0,
  }
  const { actorId: _, ...actorOn } = wrong
  const { engagedUntil: __, ...targetOn } = actorOn
  const { targetAccountId: ___, ...cardOn } = targetOn
  const { cardId: ____, ...categoryOn } = cardOn
  await refuses('actor_not_found', () => edit(SOFA, wrong))
  await refuses('financing_has_no_lock_in', () => edit(SOFA, actorOn))
  await refuses('not_a_placement', () => edit(SOFA, targetOn))
  await refuses('card_not_found', () => edit(SOFA, cardOn))
  await refuses('category_not_found', () => edit(SOFA, categoryOn))

  await refuses('placement_has_no_actor', () => edit(PLAN, actorOn))
  const { categoryId: _____, ...planOn } = targetOn
  await refuses('account_not_found', () => edit(PLAN, planOn))
})

test('a plan feeds an open investment account', async () => {
  await refuses('not_an_investment_account', () => edit(PLAN, { targetAccountId: JOINT }))
  await refuses('account_closed', () => edit(PLAN, { targetAccountId: CLOSED_BROKER }))
})

test('a plan never feeds an account it leaves, before, today or later', async () => {
  // Declared on the other broker, then moved to the everyday account, by way of a third one.
  await db()`update commitments.commitment set account_id = ${OTHER_BROKER} where id = ${PLAN}`
  await refuses('same_account', () => edit(PLAN, { targetAccountId: OTHER_BROKER, cardId: CARD }), 'today')
  await move(PLAN, CHECKING, '2026-03-01')
  await refuses('same_account', () => edit(PLAN, { targetAccountId: OTHER_BROKER }), 'where it was declared')
  // Said after what was refused before this was.
  await refuses('card_needs_expense', () => edit(PLAN, { targetAccountId: OTHER_BROKER, cardId: CARD }))

  await db()`update ledger.account set closed_on = null where id = ${CLOSED_BROKER}`
  await move(PLAN, CLOSED_BROKER, '2026-02-01')
  await refuses('same_account', () => edit(PLAN, { targetAccountId: CLOSED_BROKER }), 'on its way')
  await move(PLAN, CLOSED_BROKER, '2026-06-01')
  await refuses('same_account', () => edit(PLAN, { targetAccountId: CLOSED_BROKER }), 'announced')

  // Both moves are said again for another account: it never leaves that one.
  await move(PLAN, JOINT, '2026-02-01')
  await move(PLAN, JOINT, '2026-06-01')
  assert.equal((await edit(PLAN, { targetAccountId: CLOSED_BROKER })).targetAccountId, CLOSED_BROKER)
})

test('a commitment moves to another account from a day, and says it before', async () => {
  assert.deepEqual(await move(RENT, JOINT, '2026-03-15'), { ...(await read(RENT)), accountId: JOINT })
  const announced = await move(RENT, CHECKING, '2026-05-01')
  assert.deepEqual(
    [announced.accountId, announced.nextAccountMove],
    [JOINT, { accountId: CHECKING, effectiveOn: '2026-05-01' }],
  )
  assert.deepEqual(await events(RENT), [
    { ...event, type: 'account_changed', occurredOn: '2026-03-15', accountId: JOINT },
    { ...event, type: 'account_changed', occurredOn: '2026-05-01', accountId: CHECKING },
  ])
  await refuses('same_account', () => move(PLAN, BROKER))
})

test('a judgment keeps its note unless another one is given, and an emptied one is none', async () => {
  const noted = await judge(RENT, 'to_cancel', ' Too large ')
  assert.deepEqual([noted.judgment, noted.judgmentNote], ['to_cancel', 'Too large'])
  const again = await judge(RENT, 'essential')
  assert.deepEqual([again.judgment, again.judgmentNote], ['essential', 'Too large'])
  assert.equal((await judge(RENT, 'essential', '  ')).judgmentNote, null)
  assert.deepEqual(
    (await events(RENT)).map(({ type, occurredOn, note }) => [type, occurredOn, note]),
    [
      ['judgment_changed', TODAY, 'to_cancel: Too large'],
      ['judgment_changed', TODAY, 'essential'],
      ['judgment_changed', TODAY, 'essential'],
    ],
  )
})

test('subscriptions are judged, incomes included, with a note of 500 characters at most', async () => {
  assert.equal((await judge(SALARY, 'essential')).judgment, 'essential')
  await refuses('not_a_subscription', () => judge(SOFA, 'essential', 'x'.repeat(501)))
  await refuses('not_a_subscription', () => judge(PLAN, 'essential'))
  await refuses('note_too_long', () => judge(RENT, 'essential', 'x'.repeat(501)))
  // Counted once the blanks around it are gone.
  assert.equal((await judge(RENT, 'essential', ` ${'x'.repeat(500)} `)).judgmentNote, 'x'.repeat(500))
})

test('a new price is dated, and says what it was before', async () => {
  const before = await read(RENT)
  const changed = await price(RENT, '950.005')
  assert.deepEqual(changed, { before, after: { ...before, amount: '950.01' } })
  assert.deepEqual(await read(RENT), changed.after)
  assert.deepEqual(await events(RENT), [
    { ...event, type: 'price_changed', occurredOn: '2026-02-01', amount: '950.01', currency: 'EUR' },
  ])
})

test('the currency moves with the price, and asks for its rate only when it changes', async () => {
  const asked = (currency?: string, id = RENT) => priceRateNeeds(db(), OWNER, id, currency, TODAY)
  assert.deepEqual(await asked(), [])
  assert.deepEqual(await asked('eur'), [])
  assert.deepEqual(await asked('usd'), [{ currency: 'USD', on: TODAY }])
  // Nobody's: the gesture refuses it, not the reading of its rates.
  assert.deepEqual(await asked('usd', NOTHING), [])
  assert.deepEqual(await priceRateNeeds(db(), STRANGER, RENT, 'usd', TODAY), [])

  await refuses('no_exchange_rate', () => price(RENT, '0', 'ZZZ'))
  const { after } = await price(RENT, '12', 'usd')
  assert.deepEqual([after.amount, after.currency], ['12.00', 'USD'])
  assert.equal((await events(RENT))[0]?.currency, 'USD')
  assert.deepEqual(await asked('USD'), [])
  assert.deepEqual(await asked('EUR'), [])

  // Unchanged, its rate is not asked for again.
  const none: RateLookup = () => assert.fail('a rate was asked for')
  const said = { amount: '13', effectiveOn: TODAY }
  await changeAmount(db(), OWNER, RENT, said, TODAY, none)
  await changeAmount(db(), OWNER, RENT, { ...said, currency: 'usd' }, TODAY, none)
  await changeAmount(db(), OWNER, RENT, { ...said, currency: 'EUR' }, TODAY, none)
})

test('a price is worth a cent at least once rounded', async () => {
  assert.equal((await price(RENT, '0.005')).after.amount, '0.01')
  for (const amount of ['0.004', '0', '-5', '9999999999.995', 'NaN'])
    await refuses('bad_amount', () => price(RENT, amount), amount)
})

test('the price of a financing is its schedule, and so is its currency', async () => {
  for (const amount of ['120', '100', '0'])
    await refuses('financing_price_is_its_schedule', () => price(SOFA, amount), amount)
  await refuses('financing_price_is_its_schedule', () => price(SOFA, '120', 'EUR'))
  await refuses('financing_keeps_currency', () => price(SOFA, '120', 'USD'))
  await refuses('no_exchange_rate', () => price(SOFA, '120', 'ZZZ'))
})

test('a commitment is cancelled once, on the day it says', async () => {
  const cancelled = await cancel(RENT, '2026-04-30')
  assert.equal(cancelled.cancelledOn, '2026-04-30')
  assert.deepEqual(await events(RENT), [{ ...event, type: 'cancelled', occurredOn: '2026-04-30' }])
  await refuses('already_cancelled', () => cancel(RENT))
})

test('a financing paid off is over already: it is not cancelled', async () => {
  await db().unsafe(`
    insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
    values ('${id(31)}', '${OWNER}', '2026-04-10', 100, '${CHECKING}', '${SHOP}'),
           ('${id(32)}', '${OWNER}', '2026-05-10', 100, '${CHECKING}', '${SHOP}');
    update commitments.financing_installment set movement_id = '${id(31)}' where position = 1;
  `)
  // One line is still due.
  await cancel(SOFA)
  await db().unsafe(`
    update commitments.financing_installment set movement_id = '${id(32)}' where position = 2;
  `)
  await refuses('already_cancelled', () => cancel(SOFA))
  await db()`update commitments.commitment set cancelled_on = null where id = ${SOFA}`
  await refuses('financing_settled', () => cancel(SOFA))
})

test('a new name or a new period is held to its bounds', async () => {
  for (const label of ['x'.repeat(201), '', ' '])
    await refuses('bad_label', () => edit(RENT, { label }), `named "${label}"`)
  for (const period of [
    { periodCount: 0 },
    { periodCount: 121 },
    { periodCount: 1.5 },
    { periodUnit: 'day' as 'week' },
  ])
    for (const id of [RENT, SOFA, PLAN])
      await refuses('bad_period', () => edit(id, period), JSON.stringify(period))
  assert.equal((await edit(RENT, { label: '🏠'.repeat(200), periodCount: 120 })).periodCount, 120)
})

test('a new period leaves room for the next occurrence', async () => {
  await db()`update commitments.commitment set next_due_on = '9998-06-01'`
  await refuses('bad_day', () => edit(RENT, { periodUnit: 'year', periodCount: 2 }))
  assert.equal((await edit(RENT, { periodUnit: 'year' })).periodUnit, 'year')
  // A financing falls on the days its schedule says.
  assert.equal((await edit(SOFA, { periodUnit: 'year', periodCount: 2 })).periodCount, 2)
})

test('a commitment out of bounds is still corrected, judged, moved, priced and cancelled', async () => {
  const label = 'x'.repeat(300)
  await db()`update commitments.commitment set label = ${label}, period_count = 1000 where id = ${RENT}`

  await changes(RENT, { categoryId: HOUSING })
  // A form that sends everything back, changed or not.
  await changes(RENT, { label, periodUnit: 'month', periodCount: 1000, actorId: SHOP })
  await changes(RENT, { label: 'Flat' })
  await changes(RENT, { periodUnit: 'week' })
  await refuses('bad_period', () => edit(RENT, { periodCount: 999 }))

  await db()`update commitments.commitment set label = ${label}, period_unit = 'month' where id = ${RENT}`
  assert.equal((await judge(RENT, 'essential')).label, label)
  assert.equal((await move(RENT, JOINT, '2026-03-01')).accountId, JOINT)
  assert.equal((await price(RENT, '950')).after.amount, '950.00')
  assert.equal((await cancel(RENT)).periodCount, 1000)
})

test('a plan stays in euros', async () => {
  await refuses('plan_stays_eur', () => price(PLAN, '60', 'USD'))
  await refuses('no_exchange_rate', () => price(PLAN, '60', 'ZZZ'))
  assert.equal((await price(PLAN, '60', 'eur')).after.amount, '60.00')

  // One already recorded in dollars is priced as before, and comes back to euros.
  await db()`update commitments.commitment set currency = 'USD' where id = ${PLAN}`
  assert.equal((await price(PLAN, '70')).after.currency, 'USD')
  assert.equal((await price(PLAN, '70', 'EUR')).after.currency, 'EUR')
})
