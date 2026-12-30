import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { type CalendarDate, currency } from '@abacus/kernel'
import type { RateLookup } from '@abacus/ledger'
import { closeDb, db, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  createFinancing,
  createPlan,
  createSubscription,
  currencyNeeds,
  type FinancingInput,
  type PlanInput,
  type SubscriptionInput,
} from './declare.ts'
import type { Commitment } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'declare-owner'
const STRANGER = 'declare-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const JOINT = id(2)
const BROKER = id(3)
const CLOSED_BROKER = id(4)
const SHOP = id(5)
const HOUSING = id(6)
const CARD = id(7)
const THEIR_ACCOUNT = id(11)
const THEIR_BROKER = id(12)
const THEIR_SHOP = id(13)
const THEIR_CATEGORY = id(14)
const THEIR_CARD = id(15)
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
        ('${CLOSED_BROKER}', '${OWNER}', 'Old broker', 'investment', '2026-01-31'),
        ('${THEIR_ACCOUNT}', '${STRANGER}', 'Everyday', 'payment', null),
        ('${THEIR_BROKER}', '${STRANGER}', 'Broker', 'investment', null);
      insert into ledger.actor (id, user_id, name)
      values ('${SHOP}', '${OWNER}', 'Shop'), ('${THEIR_SHOP}', '${STRANGER}', 'Shop');
      insert into ledger.category (id, user_id, name)
      values ('${HOUSING}', '${OWNER}', 'Housing'), ('${THEIR_CATEGORY}', '${STRANGER}', 'Housing');
      insert into ledger.card (id, user_id, name, account_id, expiry_month, debit_mode)
      values ('${CARD}', '${OWNER}', 'Blue', '${CHECKING}', '2028-04-01', 'immediate'),
             ('${THEIR_CARD}', '${STRANGER}', 'Blue', '${THEIR_ACCOUNT}', '2028-04-01', 'immediate');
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

const subscription = (over: Partial<SubscriptionInput> = {}, userId = OWNER) =>
  createSubscription(
    db(),
    userId,
    {
      label: 'Streaming',
      actorId: SHOP,
      accountId: CHECKING,
      amount: '13.49',
      periodUnit: 'month',
      firstDueOn: day('2026-05-01'),
      ...over,
    },
    TODAY,
    rates,
  )

const financing = (over: Partial<FinancingInput> = {}) =>
  createFinancing(
    db(),
    OWNER,
    {
      label: 'Sofa',
      actorId: SHOP,
      accountId: CHECKING,
      installmentsTotal: 3,
      firstDueOn: day('2026-05-10'),
      ...(over.installments ? {} : { totalAmount: '1000' }),
      ...over,
    },
    TODAY,
    rates,
  )

const plan = (over: Partial<PlanInput> = {}) =>
  createPlan(
    db(),
    OWNER,
    {
      label: 'Index fund',
      accountId: CHECKING,
      targetAccountId: BROKER,
      amount: '100',
      periodUnit: 'month',
      firstDueOn: day('2026-05-05'),
      ...over,
    },
    TODAY,
  )

const lines = (...said: [dueOn: string, amount: string][]) =>
  said.map(([dueOn, amount]) => ({ dueOn: day(dueOn), amount }))

const written = async () =>
  (
    await db()<{ count: number }[]>`
      select (select count(*) from commitments.commitment)
           + (select count(*) from commitments.commitment_event)
           + (select count(*) from commitments.financing_installment) as count
    `
  )[0]!.count

/** Refused with that code, and nothing is written. */
async function refuses(code: RefusalCode, gesture: () => Promise<unknown>, what: string = code) {
  const before = await written()
  await assert.rejects(gesture(), (e: unknown) => e instanceof Refusal && e.code === code, what)
  assert.equal(await written(), before, `${what}: something was written`)
}

const history = async (commitment: Commitment) => [
  ...(await db()`
    select type, occurred_on, amount, currency from commitments.commitment_event
    where commitment_id = ${commitment.id}
  `),
]
const schedule = async (commitment: Commitment) =>
  (
    await db()<{ position: number; dueOn: string; amount: string; movementId: string | null }[]>`
      select position, due_on, amount, movement_id from commitments.financing_installment
      where commitment_id = ${commitment.id} order by position
    `
  ).map(({ position, dueOn, amount, movementId }) => [position, dueOn, amount, movementId])

test('a subscription keeps what was said of it, and its history opens on the current day', async () => {
  const declared = await subscription({
    categoryId: HOUSING,
    cardId: CARD,
    currency: 'usd',
    periodUnit: 'week',
    periodCount: 2,
    judgment: 'reducible',
    judgmentNote: 'Try the plan with ads',
    engagedUntil: day('2027-01-31'),
  })
  const { id: _, ...said } = declared
  assert.deepEqual(said, {
    kind: 'subscription',
    direction: 'outgoing',
    label: 'Streaming',
    actorId: SHOP,
    accountId: CHECKING,
    targetAccountId: null,
    categoryId: HOUSING,
    cardId: CARD,
    amount: '13.49',
    currency: 'USD',
    periodUnit: 'week',
    periodCount: 2,
    nextDueOn: '2026-05-01',
    judgment: 'reducible',
    judgmentNote: 'Try the plan with ads',
    engagedUntil: '2027-01-31',
    installmentsTotal: null,
    totalAmount: null,
    cancelledOn: null,
    settledOn: null,
    nextAccountMove: null,
  })
  assert.deepEqual(await history(declared), [
    { type: 'created', occurredOn: TODAY, amount: '13.49', currency: 'USD' },
  ])
})

test('a subscription is an expense in euros, one period apart, unless it says otherwise', async () => {
  const { direction, currency, periodCount, judgment, judgmentNote, engagedUntil, cardId, categoryId } =
    await subscription()
  assert.deepEqual(
    { direction, currency, periodCount, judgment, judgmentNote, engagedUntil, cardId, categoryId },
    {
      direction: 'outgoing',
      currency: 'EUR',
      periodCount: 1,
      judgment: null,
      judgmentNote: null,
      engagedUntil: null,
      cardId: null,
      categoryId: null,
    },
  )
  const salary = await subscription({ direction: 'incoming', judgment: 'essential' })
  assert.deepEqual([salary.direction, salary.judgment], ['incoming', 'essential'])
})

test('what a commitment names belongs to the person', async () => {
  await refuses('actor_not_found', () => subscription({ actorId: THEIR_SHOP }))
  await refuses('account_not_found', () => subscription({ accountId: THEIR_ACCOUNT }))
  await refuses('card_not_found', () => subscription({ cardId: THEIR_CARD }))
  await refuses('category_not_found', () => subscription({ categoryId: THEIR_CATEGORY }))
  await refuses('actor_not_found', () => subscription({}, STRANGER))

  await refuses('actor_not_found', () => financing({ actorId: THEIR_SHOP }))
  await refuses('account_not_found', () => financing({ accountId: THEIR_ACCOUNT }))
  await refuses('card_not_found', () => financing({ cardId: THEIR_CARD }))
  await refuses('category_not_found', () => financing({ categoryId: THEIR_CATEGORY }))

  await refuses('account_not_found', () => plan({ accountId: THEIR_ACCOUNT }))
  await refuses('account_not_found', () => plan({ targetAccountId: THEIR_BROKER }))
})

test('a card is billed an expense, on the account it debits', async () => {
  await refuses('card_needs_expense', () => subscription({ direction: 'incoming', cardId: CARD }))
  await refuses('card_other_account', () => subscription({ accountId: JOINT, cardId: CARD }))
  await refuses('card_other_account', () => financing({ accountId: JOINT, cardId: CARD }))
  assert.equal((await financing({ cardId: CARD })).cardId, CARD)
})

test('of two faults, the actor is said first, then the account, the card, the currency and the rest', async () => {
  const all: Partial<SubscriptionInput> = {
    actorId: NOTHING,
    accountId: NOTHING,
    cardId: NOTHING,
    currency: 'ZZZ',
    judgmentNote: 'x'.repeat(501),
    categoryId: NOTHING,
    periodCount: 0,
    amount: '0',
  }
  await refuses('actor_not_found', () => subscription(all))
  const { actorId: _, ...accountOn } = all
  await refuses('account_not_found', () => subscription(accountOn))
  const { accountId: __, ...cardOn } = accountOn
  await refuses('card_needs_expense', () => subscription({ ...cardOn, direction: 'incoming' }))
  await refuses('card_not_found', () => subscription(cardOn))
  const { cardId: ___, ...currencyOn } = cardOn
  await refuses('no_exchange_rate', () => subscription(currencyOn))
  const { currency: ____, ...noteOn } = currencyOn
  await refuses('note_too_long', () => subscription(noteOn))

  const wrongPlan = { installments: lines(['2026-05-10', '0']), totalAmount: '5', installmentsTotal: 2 }
  await refuses('no_exchange_rate', () => financing({ ...wrongPlan, currency: 'ZZZ' }))
  await refuses('schedule_length_mismatch', () => financing({ ...wrongPlan, periodCount: 0 }))
  await refuses('schedule_sum_mismatch', () =>
    financing({ ...wrongPlan, installmentsTotal: 1, periodCount: 0 }),
  )

  await refuses('account_not_found', () => plan({ accountId: NOTHING, targetAccountId: CHECKING }))
  await refuses('not_an_investment_account', () => plan({ targetAccountId: CHECKING }))
})

test('a judgment note holds 500 characters at most', async () => {
  await refuses('note_too_long', () => subscription({ judgmentNote: 'x'.repeat(501) }))
  assert.equal((await subscription({ judgmentNote: '🎧'.repeat(500) })).judgmentNote, '🎧'.repeat(500))
})

test('an amount is worth a cent at least once rounded, and fits its column', async () => {
  assert.equal((await subscription({ amount: '0.005' })).amount, '0.01')
  assert.equal((await plan({ amount: '0.005' })).amount, '0.01')
  assert.equal((await subscription({ amount: '9999999999.99' })).amount, '9999999999.99')
  for (const amount of ['0.004', '0', '-5', '9999999999.995', '1e3', 'NaN', '']) {
    await refuses('bad_amount', () => subscription({ amount }), `a subscription of ${amount}`)
    await refuses('bad_amount', () => plan({ amount }), `a plan of ${amount}`)
    await refuses('bad_amount', () => financing({ totalAmount: amount }), `a financing of ${amount}`)
  }
})

test('two occurrences are a whole number of weeks, months or years apart', async () => {
  const wrong = [
    { periodCount: 0 },
    { periodCount: -1 },
    { periodCount: 1.5 },
    { periodUnit: 'day' as 'week' },
  ]
  for (const period of wrong) {
    const what = JSON.stringify(period)
    await refuses('bad_period', () => subscription(period), `a subscription: ${what}`)
    await refuses('bad_period', () => plan(period), `a plan: ${what}`)
    await refuses('bad_period', () => financing(period), `a financing: ${what}`)
    const written = { installments: lines(['2026-05-10', '5']), installmentsTotal: 1 }
    await refuses('bad_period', () => financing({ ...written, ...period }), `a written schedule: ${what}`)
  }
})

test('a foreign currency is asked for its rate of the current day, and euros for none', async () => {
  assert.deepEqual(currencyNeeds(undefined, TODAY), [])
  assert.deepEqual(currencyNeeds('eur', TODAY), [])
  assert.deepEqual(currencyNeeds('usd', TODAY), [{ currency: 'USD', on: TODAY }])

  assert.equal((await subscription({ currency: 'eur' })).currency, 'EUR')
  assert.equal((await financing({ currency: 'usd' })).currency, 'USD')
  await refuses('no_exchange_rate', () => subscription({ currency: 'ZZZ' }))
  await refuses('no_exchange_rate', () => financing({ currency: 'ZZZ' }))
})

test('a financing given its total is split into equal installments one period apart', async () => {
  const sofa = await financing({ periodUnit: 'week', periodCount: 2 })
  assert.deepEqual(await schedule(sofa), [
    [1, '2026-05-10', '333.33', null],
    [2, '2026-05-24', '333.33', null],
    [3, '2026-06-07', '333.34', null],
  ])
  const { id: _, ...said } = sofa
  assert.deepEqual(said, {
    kind: 'financing',
    direction: 'outgoing',
    label: 'Sofa',
    actorId: SHOP,
    accountId: CHECKING,
    targetAccountId: null,
    categoryId: null,
    cardId: null,
    amount: '333.33',
    currency: 'EUR',
    periodUnit: 'week',
    periodCount: 2,
    nextDueOn: '2026-05-10',
    judgment: null,
    judgmentNote: null,
    engagedUntil: null,
    installmentsTotal: 3,
    totalAmount: '1000.00',
    cancelledOn: null,
    settledOn: null,
    nextAccountMove: null,
  })
  assert.deepEqual(await history(sofa), [
    { type: 'created', occurredOn: TODAY, amount: '333.33', currency: 'EUR' },
  ])
  // A month apart unless it says otherwise.
  assert.deepEqual(
    (await schedule(await financing())).map(([, dueOn]) => dueOn),
    ['2026-05-10', '2026-06-10', '2026-07-10'],
  )
})

test('a financing given its lines keeps them as the contract states them, to the cent', async () => {
  const kitchen = await financing({
    installments: lines(['2026-05-10', '100.005'], ['2026-06-12', '50'], ['2026-07-10', '49.99']),
    totalAmount: '200',
    categoryId: HOUSING,
  })
  assert.deepEqual(await schedule(kitchen), [
    [1, '2026-05-10', '100.01', null],
    [2, '2026-06-12', '50.00', null],
    [3, '2026-07-10', '49.99', null],
  ])
  assert.deepEqual([kitchen.amount, kitchen.categoryId], ['100.01', HOUSING])
  // Without a total, the lines say it.
  const alone = await financing({ installments: lines(['2026-05-10', '12.5']), installmentsTotal: 1 })
  assert.equal(alone.totalAmount, '12.50')
})

test('a financing has a total or a schedule, of the length and the sum it says', async () => {
  const { totalAmount: _, ...unsaid } = { totalAmount: undefined, label: 'Sofa' }
  await refuses('financing_needs_amount', () =>
    createFinancing(
      db(),
      OWNER,
      { ...unsaid, actorId: SHOP, accountId: CHECKING, installmentsTotal: 3, firstDueOn: day('2026-05-10') },
      TODAY,
      rates,
    ),
  )
  const installments = lines(['2026-01-10', '400'], ['2026-02-10', '400'])
  await refuses('schedule_length_mismatch', () => financing({ installments, totalAmount: '800' }))
  await refuses('schedule_sum_mismatch', () =>
    financing({ installments, installmentsTotal: 2, totalAmount: '1000' }),
  )
  await refuses('schedule_sum_mismatch', () => financing({ installmentsTotal: 0 }))
  for (const installmentsTotal of [-1, 1.5, Number.NaN])
    await refuses('schedule_length_mismatch', () => financing({ installmentsTotal }))
})

test('every line of a schedule is worth a cent at least, written or worked out', async () => {
  // 1 € in 400 leaves nothing on each line but the last.
  await refuses('bad_amount', () => financing({ totalAmount: '1', installmentsTotal: 400 }))
  for (const amount of ['0', '-20', '0.004'])
    await refuses('bad_amount', () =>
      financing({ installments: lines(['2026-05-10', '50'], ['2026-06-10', amount]), installmentsTotal: 2 }),
    )
  // Each line fits its column, their sum does not.
  const half = '5000000000'
  await refuses('bad_amount', () =>
    financing({ installments: lines(['2026-05-10', half], ['2026-06-10', half]), installmentsTotal: 2 }),
  )
  await refuses('bad_amount', () => financing({ installments: [], installmentsTotal: 0 }))
})

test('a plan moves euros into an investment account, and names nobody', async () => {
  const fund = await plan({ periodUnit: 'week', periodCount: 2 })
  const { id: _, ...said } = fund
  assert.deepEqual(said, {
    kind: 'investment_plan',
    direction: 'outgoing',
    label: 'Index fund',
    actorId: null,
    accountId: CHECKING,
    targetAccountId: BROKER,
    categoryId: null,
    cardId: null,
    amount: '100.00',
    currency: 'EUR',
    periodUnit: 'week',
    periodCount: 2,
    nextDueOn: '2026-05-05',
    judgment: null,
    judgmentNote: null,
    engagedUntil: null,
    installmentsTotal: null,
    totalAmount: null,
    cancelledOn: null,
    settledOn: null,
    nextAccountMove: null,
  })
  assert.deepEqual(await history(fund), [
    { type: 'created', occurredOn: TODAY, amount: '100.00', currency: 'EUR' },
  ])
  // The key that keeps the account an investment one compares nothing without it.
  await assert.rejects(
    db()`update ledger.account set behavior = 'savings' where id = ${BROKER}`,
    /commitment_target_account_id/,
  )
})

test('a plan feeds an open investment account, which is not the one it leaves', async () => {
  await refuses('not_an_investment_account', () => plan({ targetAccountId: JOINT }))
  await refuses('account_closed', () => plan({ targetAccountId: CLOSED_BROKER }))
  await refuses('same_account', () => plan({ accountId: BROKER }))
})

test('a financing opens on its oldest installment, the first of the contract when two fall together', async () => {
  const kitchen = await financing({
    installments: lines(['2026-07-10', '30'], ['2026-05-10', '10'], ['2026-05-10', '20']),
  })
  assert.deepEqual([kitchen.nextDueOn, kitchen.amount], ['2026-05-10', '10.00'])
  assert.deepEqual(await history(kitchen), [
    { type: 'created', occurredOn: TODAY, amount: '10.00', currency: 'EUR' },
  ])
  // The order of the contract is kept.
  assert.deepEqual(
    (await schedule(kitchen)).map(([position, dueOn, amount]) => [position, dueOn, amount]),
    [
      [1, '2026-07-10', '30.00'],
      [2, '2026-05-10', '10.00'],
      [3, '2026-05-10', '20.00'],
    ],
  )
})

test('a name has 1 to 200 characters', async () => {
  const wrong = ['x'.repeat(201), '', '  ']
  for (const label of wrong) {
    await refuses('bad_label', () => subscription({ label }), `a subscription named "${label}"`)
    await refuses('bad_label', () => financing({ label }), `a financing named "${label}"`)
    await refuses('bad_label', () => plan({ label }), `a plan named "${label}"`)
  }
  assert.equal((await subscription({ label: '🎧'.repeat(200) })).label, '🎧'.repeat(200))
})

test('two occurrences are 120 periods apart at most', async () => {
  assert.equal((await subscription({ periodCount: 120 })).periodCount, 120)
  await refuses('bad_period', () => subscription({ periodCount: 121 }))
  await refuses('bad_period', () => plan({ periodCount: 121 }))
  await refuses('bad_period', () => financing({ periodCount: 121 }))
})

test('a schedule holds 1600 installments at most, written or worked out', async () => {
  const weekly = { totalAmount: '16000', periodUnit: 'week' as const }
  assert.equal((await financing({ ...weekly, installmentsTotal: 1600 })).installmentsTotal, 1600)
  await refuses('schedule_too_long', () => financing({ ...weekly, installmentsTotal: 1601 }))
  // Refused before a single line of it is worked out.
  await refuses('schedule_too_long', () => financing({ installmentsTotal: Number.MAX_SAFE_INTEGER }))

  const installments = lines(...Array.from({ length: 1601 }, (): [string, string] => ['2026-05-10', '1']))
  await refuses('schedule_too_long', () => financing({ installments, installmentsTotal: 1601 }))
  // What was refused before the bound existed is still said first.
  await refuses('schedule_length_mismatch', () => financing({ installments, installmentsTotal: 1600 }))
  await refuses('schedule_sum_mismatch', () =>
    financing({ installments, installmentsTotal: 1601, totalAmount: '1600' }),
  )
})

test('an occurrence never falls after the year 9999', async () => {
  const late = { firstDueOn: day('9999-12-01') }
  await refuses('bad_day', () => subscription(late))
  await refuses('bad_day', () => plan(late))
  await refuses('bad_day', () => financing({ ...late, installmentsTotal: 2 }))

  assert.equal((await subscription({ firstDueOn: day('9999-11-30') })).nextDueOn, '9999-11-30')
  // Nothing follows the last installment.
  const last = await financing({ firstDueOn: day('9999-11-01'), installmentsTotal: 2 })
  assert.deepEqual(
    (await schedule(last)).map(([, dueOn]) => dueOn),
    ['9999-11-01', '9999-12-01'],
  )
})
