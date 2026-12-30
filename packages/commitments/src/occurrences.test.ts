import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { declareMovement, type RateLookup } from '@abacus/ledger'
import { closeDb, db, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  occurrenceRateNeeds,
  occurrenceToConfirm,
  pendingOccurrences,
  recordOccurrence,
  skipNextOccurrence,
} from './occurrences.ts'
import { commitmentOf, recordAccountChanged } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'occurrences-owner'
const STRANGER = 'occurrences-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const JOINT = id(2)
const BROKER = id(4)
const SHOP = id(5)
const EMPLOYER = id(6)
const HOUSING = id(7)
const CARD = id(8)
const SUBSCRIPTION = id(11)
const FINANCING = id(12)
const PLAN = id(13)
const SALARY = id(14)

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
      insert into ledger.account (id, user_id, name, behavior) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment'), ('${JOINT}', '${OWNER}', 'Joint', 'payment'),
        ('${BROKER}', '${OWNER}', 'Broker', 'investment');
      insert into ledger.actor (id, user_id, name)
      values ('${SHOP}', '${OWNER}', 'Shop'), ('${EMPLOYER}', '${OWNER}', 'Employer');
      insert into ledger.category (id, user_id, name) values ('${HOUSING}', '${OWNER}', 'Housing');
      insert into ledger.card (id, user_id, name, account_id, expiry_month, debit_mode)
      values ('${CARD}', '${OWNER}', 'Blue', '${CHECKING}', '2028-04-01', 'immediate');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

interface Declared {
  id: string
  label: string
  nextDueOn: string
  amount?: string
  unit?: 'week' | 'month' | 'year'
  count?: number
  currency?: string
  direction?: 'incoming' | 'outgoing'
  card?: string
}

async function subscription(said: Declared): Promise<void> {
  const incoming = said.direction === 'incoming'
  await db()`
    insert into commitments.commitment (id, user_id, kind, direction, label, actor_id, account_id, category_id, card_id,
                                        amount, currency, period_unit, period_count, next_due_on)
    values (${said.id}, ${OWNER}, 'subscription', ${said.direction ?? 'outgoing'}, ${said.label},
            ${incoming ? EMPLOYER : SHOP}, ${CHECKING}, ${incoming ? null : HOUSING}, ${said.card ?? null},
            ${said.amount ?? '13.49'}, ${said.currency ?? 'EUR'}, ${said.unit ?? 'month'}, ${said.count ?? 1},
            ${said.nextDueOn})
  `
}

async function plan(nextDueOn = '2026-03-10'): Promise<void> {
  await db()`
    insert into commitments.commitment (id, user_id, kind, label, account_id, amount, period_unit, next_due_on,
                                        target_account_id, target_account_behavior)
    values (${PLAN}, ${OWNER}, 'investment_plan', 'Index fund', ${CHECKING}, 50, 'month', ${nextDueOn},
            ${BROKER}, 'investment')
  `
}

/** A financing of the given lines, in the order of the contract. */
async function financing(...lines: [string, number][]): Promise<void> {
  await db()`
    insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit,
                                        next_due_on, installments_total, total_amount)
    values (${FINANCING}, ${OWNER}, 'financing', 'Sofa', ${SHOP}, ${CHECKING}, ${lines[0]![1]}, 'month',
            ${lines[0]![0]}, ${lines.length}, ${lines.reduce((sum, [, amount]) => sum + amount, 0)})
  `
  for (const [index, [dueOn, amount]] of lines.entries())
    await db()`
      insert into commitments.financing_installment (id, commitment_id, position, due_on, amount)
      values (${id(100 + index)}, ${FINANCING}, ${index + 1}, ${dueOn}, ${amount})
    `
}

const lines = async () =>
  [
    ...(await db()`
      select due_on, amount, movement_id is not null as paid from commitments.financing_installment
      where commitment_id = ${FINANCING} order by position
    `),
  ].map(({ dueOn, amount, paid }) => [dueOn, amount, paid])

type Said = Parameters<typeof occurrenceToConfirm>[3]
type Written = Parameters<typeof recordOccurrence>[4]

/** What the application entry does: hold and compose, declare in the ledger, record. */
async function confirm(commitmentId: string, said: Said & Written = {}, rates?: RateLookup) {
  return await inTransaction(async (tx) => {
    const occurrence = await occurrenceToConfirm(tx, OWNER, commitmentId, said, TODAY)
    const movement = await declareMovement(tx, OWNER, occurrence.movement, rates)
    const settled = await recordOccurrence(tx, OWNER, occurrence, movement, said, TODAY)
    return { movement, settled }
  })
}

const skip = (commitmentId: string, seen = {}) =>
  inTransaction((tx) => skipNextOccurrence(tx, OWNER, commitmentId, seen, TODAY))

const pending = async (until: string) =>
  await pendingOccurrences(db(), OWNER, { today: TODAY, until: day(until) })

const days = async (until: string, commitmentId?: string) =>
  (await pending(until)).filter((p) => !commitmentId || p.commitment.id === commitmentId).map((p) => p.dueOn)

const refused =
  (code: RefusalCode, values?: Record<string, string>) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof Refusal, String(error))
    assert.equal(error.code, code)
    if (values) assert.deepEqual(error.values, values)
    return true
  }

const held = async (commitmentId: string) => await commitmentOf(db(), OWNER, commitmentId, TODAY)

test('several late occurrences are counted, and a skipped one is passed without a movement', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Netflix', nextDueOn: '2026-05-01' })
  assert.deepEqual(await days('2026-07-15'), ['2026-05-01', '2026-06-01', '2026-07-01', '2026-08-01'])

  assert.deepEqual(await skip(SUBSCRIPTION), { skippedOn: '2026-05-01', nextDueOn: '2026-06-01' })
  assert.deepEqual(await days('2026-07-15'), ['2026-06-01', '2026-07-01', '2026-08-01'])
  assert.equal((await db()`select 1 from ledger.movement`).length, 0)
})

test('the coming period is the next month of a yearly rhythm and the next week of a weekly one', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Domain', unit: 'year', nextDueOn: '2027-03-10' })
  await subscription({ id: SALARY, label: 'Cleaning', unit: 'week', nextDueOn: '2026-09-18' })

  assert.deepEqual(await days('2027-01-31', SUBSCRIPTION), [])
  assert.deepEqual(await days('2027-02-01', SUBSCRIPTION), ['2027-03-10'])
  assert.deepEqual(await days('2026-09-10', SALARY), [])
  assert.deepEqual(await days('2026-09-11', SALARY), ['2026-09-18'])
  assert.deepEqual(
    (await pending('2026-09-11')).map((p) => p.ahead),
    [true],
  )
})

test('an occurrence due at the end of a month is brought back to the end of the shorter ones', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Rent', nextDueOn: '2026-01-31' })
  assert.deepEqual(await days('2026-03-15'), ['2026-01-31', '2026-02-28', '2026-03-28', '2026-04-28'])
  await subscription({ id: SALARY, label: 'Domain', unit: 'year', nextDueOn: '2028-02-29' })
  assert.deepEqual(await days('2029-02-01', SALARY), ['2028-02-29', '2029-02-28'])
})

test('a rhythm or a day out of bounds never fails the list, which stops at the end of the calendar', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Forever', count: 1_000_000, nextDueOn: '2026-03-01' })
  await subscription({ id: SALARY, label: 'Never', nextDueOn: '9999-12-15', unit: 'week' })
  assert.deepEqual(await days('2026-03-15'), ['2026-03-01'])
  assert.deepEqual(await days('9999-12-31', SALARY), ['9999-12-15', '9999-12-22', '9999-12-29'])
  assert.deepEqual(await skip(SUBSCRIPTION), { skippedOn: '2026-03-01', nextDueOn: '9999-12-31' })
})

test('what falls the same day is listed by label then id, and a financing never ahead of its day', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'éa', nextDueOn: '2026-03-10' })
  await subscription({ id: SALARY, label: 'Eb', nextDueOn: '2026-03-10' })
  await plan()
  await financing(['2026-04-01', 10], ['2026-03-10', 20], ['2026-03-10', 30])

  const listed = (await pending('2026-03-10')).filter((p) => p.dueOn === '2026-03-10')
  assert.deepEqual(
    listed.map((p) => [p.commitment.label, p.amount, p.installmentId, p.targetAccountId]),
    [
      ['éa', '13.49', null, null],
      ['Eb', '13.49', null, null],
      ['Index fund', '50.00', null, BROKER],
      ['Sofa', '20.00', id(101), null],
      ['Sofa', '30.00', id(102), null],
    ],
  )
  assert.deepEqual(await days('2026-03-31', FINANCING), ['2026-03-10', '2026-03-10'])
})

test('a cancelled commitment and a paid-off financing owe nothing', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Netflix', nextDueOn: '2026-03-01' })
  await financing(['2026-03-01', 10])
  await confirm(FINANCING)
  await db()`update commitments.commitment set cancelled_on = '2026-03-10' where id = ${SUBSCRIPTION}`
  assert.deepEqual(await pending('2026-12-31'), [])
})

test('each occurrence is on the account in force on its own day', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Rent', nextDueOn: '2026-02-10' })
  await financing(['2026-02-01', 10], ['2026-03-01', 10])
  for (const commitmentId of [SUBSCRIPTION, FINANCING])
    await recordAccountChanged(db(), commitmentId, { on: day('2026-03-01'), accountId: JOINT })

  assert.deepEqual(
    (await pending('2026-03-15')).map((p) => [p.dueOn, p.accountId]),
    [
      ['2026-02-01', CHECKING],
      ['2026-02-10', CHECKING],
      ['2026-03-01', JOINT],
      ['2026-03-10', JOINT],
      ['2026-04-10', JOINT],
    ],
  )
})

test('confirming writes the movement of the occurrence and moves to the next', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Netflix', nextDueOn: '2026-05-01', card: CARD })
  const { movement, settled } = await confirm(SUBSCRIPTION)

  const { kind, amount, happenedOn, sourceAccountId, targetActorId, categoryId, cardId, accrualMonth } =
    movement
  assert.deepEqual(
    { kind, amount, happenedOn, sourceAccountId, targetActorId, categoryId, cardId, accrualMonth },
    {
      kind: 'expense',
      amount: '13.49',
      happenedOn: '2026-05-01',
      sourceAccountId: CHECKING,
      targetActorId: SHOP,
      categoryId: HOUSING,
      cardId: CARD,
      accrualMonth: null,
    },
  )
  assert.deepEqual(settled, {
    dueOn: '2026-05-01',
    expected: '13.49',
    differs: false,
    usualChanged: false,
    leftInCash: null,
    nextDueOn: '2026-06-01',
  })
  assert.deepEqual(
    [...(await db()`select movement_id, commitment_id from commitments.payment`)],
    [{ movementId: movement.id, commitmentId: SUBSCRIPTION }],
  )
  assert.equal((await held(SUBSCRIPTION)).nextDueOn, '2026-06-01')
})

test('confirmed early, an income counts in the month it was due', async () => {
  await subscription({
    id: SALARY,
    label: 'Salary',
    direction: 'incoming',
    amount: '2500',
    nextDueOn: '2026-10-05',
  })
  const { movement } = await confirm(SALARY, { happenedOn: day('2026-09-28') })
  assert.deepEqual(
    [
      movement.kind,
      movement.happenedOn,
      movement.accrualMonth,
      movement.sourceActorId,
      movement.targetAccountId,
    ],
    ['income', '2026-09-28', '2026-10-01', EMPLOYER, CHECKING],
  )
})

test('a confirmed amount becomes the usual one when it is said so, and only then', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Netflix', nextDueOn: '2026-03-01' })
  const once = await confirm(SUBSCRIPTION, { amount: '15' })
  assert.deepEqual([once.settled.differs, once.settled.usualChanged], [true, false])
  assert.equal((await held(SUBSCRIPTION)).amount, '13.49')

  const same = await confirm(SUBSCRIPTION, { amount: '13.490', usualFromNowOn: true })
  assert.deepEqual([same.settled.differs, same.settled.usualChanged], [false, false])

  const forGood = await confirm(SUBSCRIPTION, { amount: '15', usualFromNowOn: true })
  assert.deepEqual([forGood.settled.differs, forGood.settled.usualChanged], [true, true])
  assert.equal((await held(SUBSCRIPTION)).amount, '15.00')
  assert.deepEqual(
    [...(await db()`select type, occurred_on, amount, currency from commitments.commitment_event`)],
    [{ type: 'price_changed', occurredOn: '2026-05-01', amount: '15.00', currency: 'EUR' }],
  )
})

test('a plan asks for the quantity before anything is written, and says what stayed in cash', async () => {
  await plan()
  await assert.rejects(confirm(PLAN), refused('needs_quantity'))
  await assert.rejects(confirm(PLAN, { quantity: '0' }), refused('needs_quantity'))
  assert.equal((await db()`select 1 from ledger.movement`).length, 0)

  const { movement, settled } = await confirm(PLAN, {
    quantity: '2',
    investedAmount: '48.20',
    happenedOn: day('2026-04-02'),
  })
  assert.deepEqual(
    [movement.kind, movement.sourceAccountId, movement.targetAccountId, movement.accrualMonth],
    ['transfer', CHECKING, BROKER, null],
  )
  assert.deepEqual([settled.leftInCash, settled.nextDueOn], ['1.80', '2026-04-10'])
})

test('confirmed after a move, an occurrence lands on the account it left, without the card of another', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Rent', nextDueOn: '2026-02-10', card: CARD })
  await recordAccountChanged(db(), SUBSCRIPTION, { on: day('2026-03-01'), accountId: JOINT })

  const before = await confirm(SUBSCRIPTION)
  assert.deepEqual([before.movement.sourceAccountId, before.movement.cardId], [CHECKING, CARD])
  const after = await confirm(SUBSCRIPTION)
  assert.deepEqual([after.movement.sourceAccountId, after.movement.cardId], [JOINT, null])
})

test('a financing is settled from its oldest line due, whatever the order of the contract', async () => {
  await financing(['2026-05-10', 100], ['2026-03-10', 150], ['2026-04-10', 150])
  assert.deepEqual(await days('2026-12-31'), ['2026-03-10', '2026-04-10', '2026-05-10'])

  const first = await confirm(FINANCING, { amount: '160', usualFromNowOn: true })
  assert.deepEqual(first.settled, {
    dueOn: '2026-03-10',
    expected: '150.00',
    differs: true,
    usualChanged: false,
    leftInCash: null,
    nextDueOn: '2026-04-10',
  })
  assert.deepEqual(await lines(), [
    ['2026-05-10', '100.00', false],
    ['2026-03-10', '160.00', true],
    ['2026-04-10', '150.00', false],
  ])
  // The nominal amount and the total are left as they were: a confirmation moves the day alone.
  const sofa = await held(FINANCING)
  assert.deepEqual([sofa.nextDueOn, sofa.amount, sofa.totalAmount], ['2026-04-10', '100.00', '400.00'])

  await confirm(FINANCING)
  const last = await confirm(FINANCING, { happenedOn: day('2026-05-12') })
  assert.equal(last.settled.nextDueOn, null)
  assert.deepEqual(
    [(await held(FINANCING)).nextDueOn, (await held(FINANCING)).settledOn],
    ['2026-05-10', '2026-05-12'],
  )
  await assert.rejects(confirm(FINANCING), refused('financing_settled'))
})

test('a line says the purchase day of a deferred card, not the day of the debit', async () => {
  await db()`
    update ledger.card set debit_mode = 'deferred', statement_day = 25, statement_shift = 'none',
           debit_day = 5, debit_shift = 'none'
    where id = ${CARD}
  `
  await financing(['2026-03-10', 10], ['2026-04-10', 10])
  await db()`update commitments.commitment set card_id = ${CARD} where id = ${FINANCING}`
  const { movement } = await confirm(FINANCING)
  assert.deepEqual([movement.purchasedOn, movement.happenedOn], ['2026-03-10', '2026-04-05'])
  assert.deepEqual((await lines())[0], ['2026-03-10', '10.00', true])
})

test('an occurrence already dealt with, or waiting behind another, is refused with the day of the next', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Netflix', nextDueOn: '2026-03-01' })
  const seen = { dueOn: day('2026-03-01') }
  await confirm(SUBSCRIPTION, seen)

  const next = { nextDueOn: '2026-04-01' }
  for (const gesture of [confirm, skip]) {
    await assert.rejects(gesture(SUBSCRIPTION, seen), refused('occurrence_settled', next))
    await assert.rejects(
      gesture(SUBSCRIPTION, { dueOn: day('2026-05-01') }),
      refused('occurrence_not_next', next),
    )
  }
  assert.equal((await db()`select 1 from ledger.movement`).length, 1)
})

test('two lines due the same day are told apart by their id', async () => {
  await financing(['2026-03-10', 20], ['2026-03-10', 30], ['2026-04-10', 40])
  const next = { nextDueOn: '2026-03-10' }
  await assert.rejects(confirm(FINANCING, { installmentId: id(101) }), refused('occurrence_not_next', next))
  await assert.rejects(confirm(FINANCING, { installmentId: id(999) }), refused('installment_not_found'))

  await confirm(FINANCING, { installmentId: id(100), dueOn: day('2026-03-10') })
  await assert.rejects(
    confirm(FINANCING, { installmentId: id(100), dueOn: day('2026-03-10') }),
    refused('occurrence_settled', next),
  )
  assert.equal((await confirm(FINANCING, { installmentId: id(101) })).movement.amount, '30.00')
})

test('the same day confirmed five times at once settles one occurrence', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Netflix', nextDueOn: '2026-03-01' })
  const answers = await Promise.allSettled(
    Array.from({ length: 5 }, () => confirm(SUBSCRIPTION, { dueOn: day('2026-03-01') })),
  )
  assert.equal(answers.filter((a) => a.status === 'fulfilled').length, 1)
  for (const answer of answers)
    if (answer.status === 'rejected') assert.ok(refused('occurrence_settled')(answer.reason))
  assert.equal((await db()`select 1 from ledger.movement`).length, 1)
})

test('what is cancelled, owed by contract or someone else’s is refused', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Netflix', nextDueOn: '2026-03-01' })
  await financing(['2026-03-10', 20])
  await assert.rejects(skip(FINANCING), refused('cannot_skip_financing'))
  await assert.rejects(
    inTransaction((tx) => occurrenceToConfirm(tx, STRANGER, SUBSCRIPTION, {}, TODAY)),
    refused('commitment_not_found'),
  )
  await assert.rejects(
    inTransaction((tx) => skipNextOccurrence(tx, STRANGER, SUBSCRIPTION, {}, TODAY)),
    refused('commitment_not_found'),
  )
  assert.deepEqual(await pendingOccurrences(db(), STRANGER, { today: TODAY, until: TODAY }), [])
  await db()`update commitments.commitment set cancelled_on = '2026-03-10' where id = ${SUBSCRIPTION}`
  await assert.rejects(confirm(SUBSCRIPTION), refused('cancelled'))
  await assert.rejects(skip(SUBSCRIPTION), refused('cancelled'))
})

test('the rate to read is the one of the day the next occurrence is paid', async () => {
  await subscription({ id: SUBSCRIPTION, label: 'Cloud', currency: 'USD', nextDueOn: '2026-03-01' })
  await financing(['2026-05-10', 100], ['2026-03-10', 150])
  await db()`update commitments.commitment set currency = 'CHF' where id = ${FINANCING}`
  await plan()
  const needs = (commitmentId: string, said = {}, userId = OWNER) =>
    occurrenceRateNeeds(db(), userId, commitmentId, said, TODAY)

  assert.deepEqual(await needs(SUBSCRIPTION), [{ currency: 'USD', on: '2026-03-01' }])
  assert.deepEqual(await needs(SUBSCRIPTION, { happenedOn: day('2026-02-27') }), [
    { currency: 'USD', on: '2026-02-27' },
  ])
  assert.deepEqual(await needs(SUBSCRIPTION, { eurAmount: '12' }), [])
  assert.deepEqual(await needs(FINANCING), [{ currency: 'CHF', on: '2026-03-10' }])
  assert.deepEqual(await needs(PLAN), [])
  assert.deepEqual(await needs(SUBSCRIPTION, {}, STRANGER), [])

  const { movement } = await confirm(SUBSCRIPTION, {}, () => ({
    from: 'USD' as never,
    to: 'EUR' as never,
    value: '0.5',
    on: day('2026-03-01'),
  }))
  assert.deepEqual(
    [movement.amount, movement.originalAmount, movement.originalCurrency],
    ['6.75', '13.49', 'USD'],
  )
})
