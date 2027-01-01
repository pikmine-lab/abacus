import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { closeDb, db, inTransaction, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  commitmentIdsOf,
  commitmentOf,
  commitmentsOf,
  commitmentsOnCard,
  holdCommitment,
  plansFeeding,
  reassignActor,
  recordAccountChanged,
  recordCancelled,
  recordCreated,
  recordJudgmentChanged,
  recordPriceChanged,
  resyncFinancing,
} from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'rows-owner'
const STRANGER = 'rows-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const JOINT = id(2)
const SAVINGS = id(3)
const BROKER = id(4)
const LANDLORD = id(5)
const AGENCY = id(6)
const HOUSING = id(7)
const CARD = id(8)
const RENT = id(11)
const SOFA = id(12)
const PLAN = id(13)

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
        ('${SAVINGS}', '${OWNER}', 'Savings', 'savings'), ('${BROKER}', '${OWNER}', 'Broker', 'investment');
      insert into ledger.actor (id, user_id, name)
      values ('${LANDLORD}', '${OWNER}', 'Landlord'), ('${AGENCY}', '${OWNER}', 'Agency');
      insert into ledger.category (id, user_id, name) values ('${HOUSING}', '${OWNER}', 'Housing');
      insert into ledger.card (id, user_id, name, account_id, expiry_month, debit_mode)
      values ('${CARD}', '${OWNER}', 'Blue', '${CHECKING}', '2028-04-01', 'immediate');

      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, category_id, card_id, amount,
                                          period_unit, period_count, next_due_on, judgment, judgment_note, engaged_until)
      values ('${RENT}', '${OWNER}', 'subscription', 'Rent', '${LANDLORD}', '${CHECKING}', '${HOUSING}', '${CARD}', 900.5,
              'month', 1, '2026-04-01', 'essential', 'home', '2027-01-31');
      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, currency, period_unit,
                                          next_due_on, installments_total, total_amount)
      values ('${SOFA}', '${OWNER}', 'financing', 'Sofa', '${AGENCY}', '${CHECKING}', 100, 'USD', 'month', '2026-02-10', 3, 300);
      insert into commitments.commitment (id, user_id, kind, label, account_id, amount, period_unit, next_due_on,
                                          target_account_id, target_account_behavior, cancelled_on)
      values ('${PLAN}', '${OWNER}', 'investment_plan', 'Index fund', '${CHECKING}', 50, 'week', '2026-03-20',
              '${BROKER}', 'investment', '2026-03-01');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

const notFound = (error: unknown) => error instanceof Refusal && error.code === 'commitment_not_found'

/** Announces the account of the rent from a day on. */
const moves = (accountId: string, on: string) => recordAccountChanged(db(), RENT, { on: day(on), accountId })

/** The lines of the sofa: the day each is due, and whether it is paid, on that same day. */
async function schedule(...lines: { dueOn: string; amount?: number; paid?: boolean }[]): Promise<void> {
  for (const [index, { dueOn, amount = 100, paid = false }] of lines.entries()) {
    const movementId = paid ? id(100 + index) : null
    if (movementId)
      await db()`
        insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
        values (${movementId}, ${OWNER}, ${dueOn}, ${amount}, ${CHECKING}, ${AGENCY})
      `
    await db()`
      insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id)
      values (${SOFA}, ${index + 1}, ${dueOn}, ${amount}, ${movementId})
    `
  }
}

test('a commitment is read by its id, days and amounts as texts', async () => {
  assert.deepEqual(await commitmentOf(db(), OWNER, RENT, TODAY), {
    id: RENT,
    kind: 'subscription',
    direction: 'outgoing',
    label: 'Rent',
    actorId: LANDLORD,
    accountId: CHECKING,
    targetAccountId: null,
    categoryId: HOUSING,
    cardId: CARD,
    amount: '900.50',
    currency: 'EUR',
    periodUnit: 'month',
    periodCount: 1,
    nextDueOn: '2026-04-01',
    judgment: 'essential',
    judgmentNote: 'home',
    engagedUntil: '2027-01-31',
    installmentsTotal: null,
    totalAmount: null,
    cancelledOn: null,
    settledOn: null,
    nextAccountMove: null,
  })

  const sofa = await commitmentOf(db(), OWNER, SOFA, TODAY)
  assert.deepEqual(
    [sofa.kind, sofa.currency, sofa.installmentsTotal, sofa.totalAmount],
    ['financing', 'USD', 3, '300.00'],
  )
  const plan = await commitmentOf(db(), OWNER, PLAN, TODAY)
  assert.deepEqual(
    [plan.kind, plan.actorId, plan.targetAccountId, plan.cancelledOn],
    ['investment_plan', null, BROKER, '2026-03-01'],
  )
})

test('what belongs to someone else is refused as what does not exist, read or held', async () => {
  for (const read of [commitmentOf, holdCommitment]) {
    await assert.rejects(read(db(), STRANGER, RENT, TODAY), notFound)
    await assert.rejects(read(db(), OWNER, id(99), TODAY), notFound)
  }
})

test('several commitments are read as each is alone, what is missing or of someone else left out', async () => {
  await moves(JOINT, '2026-02-01')
  const read = await commitmentsOf(db(), OWNER, [SOFA, id(99), RENT], TODAY)
  assert.deepEqual([...read.keys()].toSorted(), [RENT, SOFA])
  assert.deepEqual(read.get(RENT), await commitmentOf(db(), OWNER, RENT, TODAY))
  assert.equal(read.get(RENT)?.accountId, JOINT)
  const before = await commitmentsOf(db(), OWNER, [RENT], day('2026-01-31'))
  assert.equal(before.get(RENT)?.accountId, CHECKING)

  assert.equal((await commitmentsOf(db(), STRANGER, [RENT, SOFA], TODAY)).size, 0)
  assert.equal((await commitmentsOf(db(), OWNER, [], TODAY)).size, 0)
})

test('every commitment of a person is named, those cancelled or paid off included, and nobody else’s', async () => {
  const AGENCY_THERE = id(21)
  const CHECKING_THERE = id(22)
  const PHONE_THERE = id(23)
  await schedule({ dueOn: '2026-02-10', paid: true })
  await db()`insert into ledger.actor (id, user_id, name) values (${AGENCY_THERE}, ${STRANGER}, 'Agency')`
  await db()`
    insert into ledger.account (id, user_id, name, behavior)
    values (${CHECKING_THERE}, ${STRANGER}, 'Everyday', 'payment')
  `
  await db()`
    insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on)
    values (${PHONE_THERE}, ${STRANGER}, 'subscription', 'Phone', ${AGENCY_THERE}, ${CHECKING_THERE}, 20, 'month', ${TODAY})
  `
  assert.equal((await commitmentOf(db(), OWNER, SOFA, TODAY)).settledOn, '2026-02-10')

  assert.deepEqual((await commitmentIdsOf(db(), OWNER)).toSorted(), [RENT, SOFA, PLAN])
  assert.deepEqual(await commitmentIdsOf(db(), STRANGER), [PHONE_THERE])
  assert.deepEqual(await commitmentIdsOf(db(), 'nobody'), [])
})

test('the account is the one of the day asked for, and the next move already announced comes with it', async () => {
  await moves(JOINT, '2026-02-01')
  await moves(SAVINGS, '2026-05-01')
  await moves(CHECKING, '2026-04-01')

  const on = async (text: string) => {
    const { accountId, nextAccountMove } = await commitmentOf(db(), OWNER, RENT, day(text))
    return { accountId, nextAccountMove }
  }
  assert.deepEqual(await on('2026-01-31'), {
    accountId: CHECKING,
    nextAccountMove: { accountId: JOINT, effectiveOn: '2026-02-01' },
  })
  assert.deepEqual(await on('2026-02-01'), {
    accountId: JOINT,
    nextAccountMove: { accountId: CHECKING, effectiveOn: '2026-04-01' },
  })
  assert.deepEqual(await on('2026-05-01'), { accountId: SAVINGS, nextAccountMove: null })
})

test('a move announced twice for one day is the last one said', async () => {
  await moves(JOINT, '2026-02-01')
  await moves(SAVINGS, '2026-02-01')
  assert.equal((await commitmentOf(db(), OWNER, RENT, TODAY)).accountId, SAVINGS)
})

test('a financing is settled on the day of its last payment, whatever the order of its lines', async () => {
  const settledOn = async () => (await commitmentOf(db(), OWNER, SOFA, TODAY)).settledOn
  assert.equal(await settledOn(), null)

  await schedule(
    { dueOn: '2026-03-10', paid: true },
    { dueOn: '2026-01-10', paid: true },
    { dueOn: '2026-02-10' },
  )
  assert.equal(await settledOn(), null)

  await db()`delete from commitments.financing_installment where movement_id is null`
  assert.equal(await settledOn(), '2026-03-10')
})

test('a commitment held by someone else is read once they are done, with what they changed', {
  timeout: 10_000,
}, async () => {
  const held = Promise.withResolvers<void>()
  const first = inTransaction(async (tx) => {
    await holdCommitment(tx, OWNER, RENT, TODAY)
    held.resolve()
    // The other transaction has started to wait for the row.
    for (let waits = false; !waits; )
      [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (
          select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
        ) as waits
      `
    await tx`update commitments.commitment set amount = 950 where id = ${RENT}`
    await recordAccountChanged(tx, RENT, { on: day('2026-03-01'), accountId: JOINT })
  })
  await held.promise
  const second = inTransaction((tx) => holdCommitment(tx, OWNER, RENT, TODAY))

  const [, { amount, accountId }] = await Promise.all([first, second])
  assert.deepEqual({ amount, accountId }, { amount: '950.00', accountId: JOINT })
})

test('the commitments of a card are counted, those cancelled included', async () => {
  assert.equal(await commitmentsOnCard(db(), CARD), 1)
  await db()`update commitments.commitment set card_id = ${CARD}, cancelled_on = '2026-03-01' where id = ${SOFA}`
  assert.equal(await commitmentsOnCard(db(), CARD), 2)
  assert.equal(await commitmentsOnCard(db(), id(99)), 0)
})

test('the plans that feed an account are counted for their owner, those stopped included', async () => {
  assert.equal(await plansFeeding(db(), OWNER, BROKER), 1)
  await db()`update commitments.commitment set cancelled_on = null where id = ${PLAN}`
  assert.equal(await plansFeeding(db(), OWNER, BROKER), 1)
  // What a plan leaves is not what it feeds.
  assert.equal(await plansFeeding(db(), OWNER, CHECKING), 0)
  assert.equal(await plansFeeding(db(), STRANGER, BROKER), 0)
  assert.equal(await plansFeeding(db(), OWNER, id(99)), 0)
})

test('the commitments of an actor pass to another one, and nobody else’s do', async () => {
  const actors = async () =>
    (await db()`select actor_id from commitments.commitment order by id`).map(({ actorId }) => actorId)

  await reassignActor(db(), STRANGER, LANDLORD, AGENCY)
  assert.deepEqual(await actors(), [LANDLORD, AGENCY, null])
  await reassignActor(db(), OWNER, LANDLORD, AGENCY)
  assert.deepEqual(await actors(), [AGENCY, AGENCY, null])
})

test('a financing says what its lines say, and its next installment is the oldest one still due', async () => {
  // Out of order: the second line is due before the first, on the same day as the third.
  await schedule(
    { dueOn: '2026-05-10', amount: 10 },
    { dueOn: '2026-04-10', amount: 20 },
    { dueOn: '2026-04-10', amount: 30 },
    { dueOn: '2026-01-10', amount: 40.5, paid: true },
  )
  await resyncFinancing(db(), SOFA)
  const { nextDueOn, amount, installmentsTotal, totalAmount } = await commitmentOf(db(), OWNER, SOFA, TODAY)
  assert.deepEqual(
    { nextDueOn, amount, installmentsTotal, totalAmount },
    { nextDueOn: '2026-04-10', amount: '20.00', installmentsTotal: 4, totalAmount: '100.50' },
  )
})

test('a financing with nothing left to pay keeps its last installment, and one without a line keeps all', async () => {
  const kept = async () => {
    await resyncFinancing(db(), SOFA)
    const { nextDueOn, amount, installmentsTotal, totalAmount } = await commitmentOf(db(), OWNER, SOFA, TODAY)
    return [nextDueOn, amount, installmentsTotal, totalAmount]
  }
  assert.deepEqual(await kept(), ['2026-02-10', '100.00', 3, '300.00'])
  await schedule({ dueOn: '2026-01-10', amount: 40, paid: true })
  assert.deepEqual(await kept(), ['2026-02-10', '100.00', 1, '40.00'])
})

test('the history says each event with what it needs, and nothing more', async () => {
  const on = day('2026-03-01')
  await recordCreated(db(), RENT, { on, amount: '900.50', currency: 'EUR' })
  await recordPriceChanged(db(), RENT, { on, amount: '950', currency: 'USD' })
  await recordJudgmentChanged(db(), RENT, { on, judgment: 'reducible', note: 'too large' })
  await recordJudgmentChanged(db(), RENT, { on, judgment: 'essential' })
  await recordAccountChanged(db(), RENT, { on, accountId: JOINT })
  await recordCancelled(db(), RENT, { on })

  const nothing = { occurredOn: on, amount: null, currency: null, note: null, accountId: null }
  assert.deepEqual(
    [
      ...(await db()`
        select type, occurred_on, amount, currency, note, account_id from commitments.commitment_event
        where commitment_id = ${RENT} order by created_at
      `),
    ],
    [
      { type: 'created', ...nothing, amount: '900.50', currency: 'EUR' },
      { type: 'price_changed', ...nothing, amount: '950.00', currency: 'USD' },
      { type: 'judgment_changed', ...nothing, note: 'reducible: too large' },
      { type: 'judgment_changed', ...nothing, note: 'essential' },
      { type: 'account_changed', ...nothing, accountId: JOINT },
      { type: 'cancelled', ...nothing },
    ],
  )
})
