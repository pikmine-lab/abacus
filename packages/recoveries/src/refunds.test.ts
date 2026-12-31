import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { getMovements, holdMovements, type LedgerMovement } from '@abacus/ledger'
import { closeDb, db, type Executor, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { type IncomeSaid, refundDefaults, releaseMovement, tieIncome, untie } from './refunds.ts'
import { holdShares, sharesOn } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'refunds-owner'
const STRANGER = 'refunds-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const MISSING = id(0)
const CHECKING = id(1)
const JOINT = id(2)
const THEIR_CHECKING = id(3)
const CARD = id(4)
const SHOP = id(5)
const LEA = id(6)
const MARC = id(7)
const THEIR_FRIEND = id(8)
const GYM = id(11)
const SALARY = id(12)
const LAPTOP = id(13)
const THEIR_GYM = id(14)
const PLACEMENT = id(15)
const DINNER = id(21)
const TRAIN = id(22)
const INSTALLMENT = id(23)
const THEIR_DINNER = id(24)
const GYM_JANUARY = id(25)
const LEA_ON_DINNER = id(31)
const LEA_ON_LAPTOP = id(32)
const LEA_ON_GYM = id(33)
const THEIR_SHARE = id(34)
const THEIR_INCOME = id(41)

const day = (text: string) => text as CalendarDate
const TODAY = day('2026-03-15')

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}

/*
 * Lea owes 30 of a dinner of 90, nobody anything of a train of 60. A laptop is
 * paid in three installments of 100, all owed by Lea on the total. She also owes
 * 10 of each month of the gym, a rule no refund pays back.
 */
beforeEach(async () => {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment'), ('${JOINT}', '${OWNER}', 'Joint', 'payment'),
        ('${THEIR_CHECKING}', '${STRANGER}', 'Everyday', 'payment');
      insert into ledger.card (id, user_id, name, account_id, expiry_month, debit_mode)
      values ('${CARD}', '${OWNER}', 'Gold', '${CHECKING}', '2029-09-01', 'immediate');
      insert into ledger.actor (id, user_id, name) values
        ('${SHOP}', '${OWNER}', 'Shop'), ('${LEA}', '${OWNER}', 'Lea'), ('${MARC}', '${OWNER}', 'Marc'),
        ('${THEIR_FRIEND}', '${STRANGER}', 'Friend');
      insert into commitments.commitment (id, user_id, kind, direction, label, actor_id, account_id, target_account_id,
                                          amount, period_unit, next_due_on, installments_total, total_amount) values
        ('${GYM}', '${OWNER}', 'subscription', 'outgoing', 'Gym', '${SHOP}', '${CHECKING}', null, 79, 'month', '2026-02-05', null, null),
        ('${SALARY}', '${OWNER}', 'subscription', 'incoming', 'Salary', '${MARC}', '${CHECKING}', null, 1000, 'month', '2026-02-28', null, null),
        ('${LAPTOP}', '${OWNER}', 'financing', 'outgoing', 'Laptop', '${SHOP}', '${CHECKING}', null, 100, 'month', '2026-02-10', 3, 300),
        ('${PLACEMENT}', '${OWNER}', 'investment_plan', 'outgoing', 'Placement', null, '${CHECKING}', '${JOINT}', 50, 'month', '2026-02-10', null, null),
        ('${THEIR_GYM}', '${STRANGER}', 'subscription', 'outgoing', 'Gym', '${THEIR_FRIEND}', '${THEIR_CHECKING}', null, 79, 'month', '2026-02-05', null, null);
      insert into ledger.movement (id, user_id, happened_on, purchased_on, amount, source_account_id, target_actor_id) values
        ('${DINNER}', '${OWNER}', '2026-02-28', '2026-02-01', 90, '${CHECKING}', '${SHOP}'),
        ('${TRAIN}', '${OWNER}', '2026-02-02', null, 60, '${JOINT}', '${SHOP}'),
        ('${INSTALLMENT}', '${OWNER}', '2026-01-10', null, 100, '${CHECKING}', '${SHOP}'),
        ('${GYM_JANUARY}', '${OWNER}', '2026-01-05', null, 79, '${CHECKING}', '${SHOP}'),
        ('${THEIR_DINNER}', '${STRANGER}', '2026-02-01', null, 30, '${THEIR_CHECKING}', '${THEIR_FRIEND}');
      insert into ledger.movement (id, user_id, happened_on, amount, source_actor_id, target_account_id) values
        ('${THEIR_INCOME}', '${STRANGER}', '2026-02-03', 12, '${THEIR_FRIEND}', '${THEIR_CHECKING}');
      insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id) values
        ('${LAPTOP}', 1, '2026-01-10', 100, '${INSTALLMENT}'), ('${LAPTOP}', 2, '2026-02-10', 100, null),
        ('${LAPTOP}', 3, '2026-03-10', 100, null);
      insert into commitments.payment (movement_id, commitment_id) values
        ('${INSTALLMENT}', '${LAPTOP}'), ('${GYM_JANUARY}', '${GYM}');
      insert into recoveries.advance_share (id, user_id, movement_id, commitment_id, per_occurrence, debtor_actor_id, amount) values
        ('${LEA_ON_DINNER}', '${OWNER}', '${DINNER}', null, false, '${LEA}', 30),
        ('${LEA_ON_LAPTOP}', '${OWNER}', null, '${LAPTOP}', false, '${LEA}', 300),
        ('${LEA_ON_GYM}', '${OWNER}', null, '${GYM}', true, '${LEA}', 10),
        ('${THEIR_SHARE}', '${STRANGER}', '${THEIR_DINNER}', null, false, '${THEIR_FRIEND}', 30);
      insert into recoveries.refund (movement_id, share_id) values ('${THEIR_INCOME}', '${THEIR_SHARE}');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

const refused = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const NONE = { refundsShareId: null, reservesCommitmentId: null }

interface Written {
  amount?: number
  sourceActorId?: string | null
  sourceAccountId?: string | null
  targetActorId?: string | null
  targetAccountId?: string | null
  cardId?: string | null
}

/** An income from Lea of 20 unless told otherwise, as the ledger leaves it before anything is tied to it. */
async function written(over: Written = {}, sql: Executor = db()): Promise<LedgerMovement> {
  const row = {
    userId: OWNER,
    happenedOn: '2026-03-01',
    ...{ amount: 20, sourceActorId: LEA, targetAccountId: CHECKING },
    ...over,
  }
  const [{ id: created }] = await sql<[{ id: string }]>`insert into ledger.movement ${sql(row)} returning id`
  return await read(created, sql)
}

async function read(movementId: string, sql: Executor = db()): Promise<LedgerMovement> {
  const [movement] = await getMovements(sql, OWNER, [movementId])
  return movement ?? assert.fail(`No movement ${movementId}`)
}

const EXPENSE = { sourceActorId: null, sourceAccountId: CHECKING, targetActorId: SHOP, targetAccountId: null }
const TRANSFER = { sourceActorId: null, sourceAccountId: CHECKING, targetAccountId: JOINT }

async function linksOf(movementId: string) {
  const [refund] = await db()`select share_id from recoveries.refund where movement_id = ${movementId}`
  const [funding] = await db()`
    select commitment_id from recoveries.reserve_funding where movement_id = ${movementId}
  `
  return { refundsShareId: refund?.shareId ?? null, reservesCommitmentId: funding?.commitmentId ?? null }
}

const tie = (movement: LedgerMovement, said: IncomeSaid, paysInvoice = false) =>
  inTransaction((tx) => tieIncome(tx, OWNER, movement, said, { paysInvoice }))

/** The same movement corrected by the ledger, then tied again, as one gesture does it. */
const correct = (
  before: LedgerMovement,
  to: Written & { note?: string },
  said: IncomeSaid = {},
  paysInvoice = false,
) =>
  inTransaction(async (tx) => {
    await holdMovements(tx, OWNER, [before.id])
    await tx`update ledger.movement set ${tx({ ...to, updatedAt: new Date() })} where id = ${before.id}`
    return await tieIncome(tx, OWNER, await read(before.id, tx), said, { paysInvoice, before })
  })

const owedOn = async (movementId: string) =>
  (await sharesOn(db(), OWNER, { movementIds: [movementId] })).map((share) => [
    share.debtorActorId,
    share.amount,
    share.refunded,
  ])

const cancel = (commitmentId: string) =>
  db()`update commitments.commitment set cancelled_on = '2026-02-20' where id = ${commitmentId}`

test('a refund comes from its debtor and never exceeds the share, to the cent', async () => {
  await assert.rejects(
    tie(await written({ sourceActorId: MARC }), { refund: { shareId: LEA_ON_DINNER } }),
    refused('refund_other_debtor'),
  )
  await assert.rejects(
    tie(await written({ amount: 30.01 }), { refund: { movementId: DINNER } }),
    refused('refund_above_share'),
  )
  await tie(await written({ amount: 20 }), { refund: { movementId: DINNER } })
  await assert.rejects(
    tie(await written({ amount: 10.01 }), { refund: { shareId: LEA_ON_DINNER } }),
    refused('refund_above_share'),
  )
  await tie(await written({ amount: 10 }), { refund: { shareId: LEA_ON_DINNER } })
  assert.deepEqual(await owedOn(DINNER), [[LEA, '30.00', '30.00']])
})

test('a refund of an expense its sender owed nothing on creates the share it pays back', async () => {
  const paid = await written({ amount: 25, sourceActorId: MARC })
  const { links, changed } = await tie(paid, { refund: { movementId: DINNER } })
  assert.equal(changed, true)
  assert.deepEqual(await owedOn(DINNER), [
    [LEA, '30.00', '0.00'],
    [MARC, '25.00', '25.00'],
  ])
  assert.deepEqual(await linksOf(paid.id), links)

  // Only within what is left of the expense, and nothing is written past it.
  const tooMuch = await written({ amount: 60.01 })
  await assert.rejects(tie(tooMuch, { refund: { movementId: TRAIN } }), refused('advance_amount_too_large'))
  assert.deepEqual(await owedOn(TRAIN), [])
  assert.deepEqual(await linksOf(tooMuch.id), NONE)
})

test('only an expense is paid back: an income or a transfer owes no share', async () => {
  const from = await written()
  for (const other of [await written(), await written(TRANSFER), from])
    await assert.rejects(tie(from, { refund: { movementId: other.id } }), refused('advance_is_expense'))
})

test('a refund linked to an installment pays the claim its sender has on the total', async () => {
  const paid = await written({ amount: 100 })
  const { links } = await tie(paid, { refund: { movementId: INSTALLMENT } })
  assert.equal(links.refundsShareId, LEA_ON_LAPTOP)
  assert.deepEqual(await owedOn(INSTALLMENT), [])

  // The claim takes the whole installment: nobody else can owe a part of it.
  await assert.rejects(
    tie(await written({ amount: 10, sourceActorId: MARC }), { refund: { movementId: INSTALLMENT } }),
    refused('advance_amount_too_large'),
  )
})

test('what its sender owes on the expense itself comes before their claim on the total', async () => {
  await db()`update recoveries.advance_share set amount = 150 where id = ${LEA_ON_LAPTOP}`
  const [own] = await db()<[{ id: string }]>`
    insert into recoveries.advance_share (user_id, movement_id, debtor_actor_id, amount)
    values (${OWNER}, ${INSTALLMENT}, ${LEA}, 40) returning id
  `
  const { links } = await tie(await written(), { refund: { movementId: INSTALLMENT } })
  assert.equal(links.refundsShareId, own.id)
})

test('a share of each occurrence is a rule: neither its id nor an occurrence leads a refund to it', async () => {
  await assert.rejects(tie(await written(), { refund: { shareId: LEA_ON_GYM } }), refused('claim_is_a_rule'))
  // The rule is owed on a financing this time, whose installment nobody owes yet.
  await db()`update recoveries.advance_share set per_occurrence = true, amount = 10 where id = ${LEA_ON_LAPTOP}`
  const { links } = await tie(await written(), { refund: { movementId: INSTALLMENT } })
  assert.notEqual(links.refundsShareId, LEA_ON_LAPTOP)
  assert.deepEqual(await owedOn(INSTALLMENT), [[LEA, '20.00', '20.00']])
})

test('an income is linked afterwards, moved, said again and unlinked, and tells when its links changed', async () => {
  const paid = await written()
  assert.deepEqual(await correct(paid, {}), { links: NONE, changed: false })
  const onDinner = { ...NONE, refundsShareId: LEA_ON_DINNER }
  assert.deepEqual(await correct(paid, {}, { refund: { movementId: DINNER } }), {
    links: onDinner,
    changed: true,
  })
  // It counts once in what came back, whichever way it is said again.
  for (const refund of [{ shareId: LEA_ON_DINNER }, { movementId: DINNER }])
    assert.deepEqual(await correct(paid, {}, { refund }), { links: onDinner, changed: false })
  assert.deepEqual(await correct(paid, { note: 'Thanks' }), { links: onDinner, changed: false })

  const moved = await correct(paid, {}, { refund: { movementId: TRAIN } })
  assert.equal(moved.changed, true)
  assert.deepEqual(await linksOf(paid.id), moved.links)
  assert.deepEqual(await owedOn(DINNER), [[LEA, '30.00', '0.00']])
  assert.deepEqual(await owedOn(TRAIN), [[LEA, '20.00', '20.00']])

  assert.deepEqual(await correct(paid, {}, { refund: null }), { links: NONE, changed: true })
  assert.deepEqual(await linksOf(paid.id), NONE)
  assert.deepEqual(await correct(paid, {}, { refund: null, reservesCommitmentId: null }), {
    links: NONE,
    changed: false,
  })
})

test('a correction that says nothing of a link, or says the same, does not write it', async () => {
  const paid = await written()
  await tie(paid, { refund: { shareId: LEA_ON_DINNER } })
  const writtenBy = async () =>
    (await db()`select xmin::text from recoveries.refund where movement_id = ${paid.id}`)[0]
  const first = await writtenBy()
  await correct(paid, { amount: 10 })
  await correct(paid, {}, { refund: { movementId: DINNER } })
  assert.deepEqual(await writtenBy(), first)
})

test('an income goes from a share to a reserve and back when one link is said and the other taken away', async () => {
  const paid = await written()
  await tie(paid, { refund: { shareId: LEA_ON_DINNER } })
  const toReserve = await correct(paid, {}, { refund: null, reservesCommitmentId: GYM })
  assert.deepEqual(toReserve, { links: { ...NONE, reservesCommitmentId: GYM }, changed: true })
  assert.deepEqual(await linksOf(paid.id), toReserve.links)
  const back = await correct(paid, {}, { refund: { shareId: LEA_ON_DINNER }, reservesCommitmentId: null })
  assert.deepEqual(back, { links: { ...NONE, refundsShareId: LEA_ON_DINNER }, changed: true })
  assert.deepEqual(await linksOf(paid.id), back.links)
})

test('a kept link is checked again once what it was checked on changes, and only then', async () => {
  const refund = await written({ amount: 30 })
  await tie(refund, { refund: { shareId: LEA_ON_DINNER } })
  const reserve = await written({ amount: 30 })
  await tie(reserve, { reservesCommitmentId: GYM })
  for (const [paid, to, code] of [
    [refund, { amount: 30.01 }, 'refund_above_share'],
    [refund, { sourceActorId: MARC }, 'refund_other_debtor'],
    [refund, { cardId: CARD }, 'refund_has_no_card'],
    [refund, EXPENSE, 'refund_is_income'],
    [refund, TRANSFER, 'refund_is_income'],
    [reserve, { cardId: CARD }, 'reserve_has_no_card'],
    [reserve, EXPENSE, 'reserve_is_income'],
    [reserve, TRANSFER, 'reserve_is_income'],
  ] as const)
    await assert.rejects(correct(paid, to), refused(code), JSON.stringify(to))
  assert.equal((await correct(refund, { amount: 29, targetAccountId: JOINT })).changed, false)
  // Its link taken away by the same correction, nothing holds it back.
  assert.deepEqual(await correct(refund, EXPENSE, { refund: null }), { links: NONE, changed: true })
  const spent = await written({ amount: 30 })
  await tie(spent, { reservesCommitmentId: GYM })
  assert.deepEqual(await correct(spent, EXPENSE, { reservesCommitmentId: null }), {
    links: NONE,
    changed: true,
  })

  // Out of the rules already: more came back than the share. Its note is still corrected.
  const over = await written({ amount: 30 })
  await tie(over, { refund: { shareId: LEA_ON_DINNER } })
  await db()`update recoveries.advance_share set amount = 10 where id = ${LEA_ON_DINNER}`
  assert.equal((await correct(over, { note: 'Thanks' })).changed, false)
  await assert.rejects(
    correct(over, { note: 'Thanks' }, { refund: { shareId: LEA_ON_DINNER } }),
    refused('refund_above_share'),
  )
  await assert.rejects(correct(over, { amount: 31 }), refused('refund_above_share'))
  // Not told what the movement was, nothing says the link still holds.
  await assert.rejects(tie(over, {}), refused('refund_above_share'))
  await db()`update ledger.movement set card_id = ${CARD} where id = ${reserve.id}`
  assert.equal((await correct(await read(reserve.id), { note: 'Thanks' })).changed, false)
})

test('only an income feeds a reserve, of an expense commitment', async () => {
  const reserves = (reservesCommitmentId: string) => ({ reservesCommitmentId })
  await assert.rejects(tie(await written(EXPENSE), reserves(GYM)), refused('reserve_is_income'))
  await assert.rejects(tie(await written(TRANSFER), reserves(GYM)), refused('reserve_is_income'))
  for (const other of [SALARY, PLACEMENT])
    await assert.rejects(tie(await written(), reserves(other)), refused('reserve_needs_expense'))
  await assert.rejects(tie(await written(), reserves(GYM), true), refused('reserve_has_no_invoice'))
  for (const commitment of [GYM, LAPTOP]) {
    const paid = await written()
    assert.deepEqual((await tie(paid, reserves(commitment))).links, { ...NONE, ...reserves(commitment) })
    assert.deepEqual(await linksOf(paid.id), { ...NONE, ...reserves(commitment) })
  }
})

test('a commitment that is over takes no new link, and keeps the one it had through any correction', async () => {
  const fed = await written()
  await tie(fed, { reservesCommitmentId: GYM })
  await cancel(GYM)
  await assert.rejects(tie(await written(), { reservesCommitmentId: GYM }), refused('commitment_over'))
  for (const [to, said] of [
    [{ note: 'From my parents' }, {}],
    [{ amount: 50 }, {}],
    [{}, { reservesCommitmentId: GYM }],
  ] as const)
    assert.equal((await correct(fed, to, said)).changed, false)

  // A financing is over once nothing of its schedule is left to pay.
  await db()`delete from commitments.financing_installment where movement_id is null`
  await assert.rejects(tie(await written(), { reservesCommitmentId: LAPTOP }), refused('commitment_over'))
})

test('an income has one link at most, whichever it had first, and one that pays an invoice feeds no reserve', async () => {
  const refund = { refund: { shareId: LEA_ON_DINNER } }
  const reserve = { reservesCommitmentId: GYM }
  await assert.rejects(tie(await written(), { ...refund, ...reserve }), refused('reserve_or_refund'))
  const refunding = await written()
  await tie(refunding, refund)
  await assert.rejects(correct(refunding, {}, reserve), refused('reserve_or_refund'))
  const feeding = await written()
  await tie(feeding, reserve)
  await assert.rejects(correct(feeding, {}, refund), refused('reserve_or_refund'))
  await assert.rejects(correct(feeding, {}, { refund: { movementId: DINNER } }), refused('reserve_or_refund'))
  // The invoice is what the correction adds: the reserve is kept, and refuses it.
  await assert.rejects(correct(feeding, {}, {}, true), refused('reserve_has_no_invoice'))
  // A refund may settle an invoice too: nothing here says otherwise.
  assert.equal((await correct(refunding, {}, {}, true)).changed, false)
})

test('of two faults, the one read first is always the same', async () => {
  const both = { refund: { shareId: MISSING }, reservesCommitmentId: MISSING }
  const cases: [RefusalCode, Written, IncomeSaid, boolean?][] = [
    ['refund_has_no_card', { ...EXPENSE, cardId: CARD }, both, true],
    ['reserve_has_no_card', { ...EXPENSE, cardId: CARD }, { reservesCommitmentId: MISSING }, true],
    ['reserve_is_income', EXPENSE, both, true],
    ['reserve_or_refund', {}, both, true],
    ['reserve_has_no_invoice', {}, { reservesCommitmentId: MISSING }, true],
    ['refund_is_income', EXPENSE, { refund: { shareId: MISSING } }],
    ['refund_is_income', EXPENSE, { refund: { movementId: MISSING } }],
    ['claim_is_a_rule', { sourceActorId: MARC, amount: 500 }, { refund: { shareId: LEA_ON_GYM } }],
    ['refund_other_debtor', { sourceActorId: MARC, amount: 500 }, { refund: { shareId: LEA_ON_DINNER } }],
  ]
  for (const [code, over, said, paysInvoice] of cases)
    await assert.rejects(tie(await written(over), said, paysInvoice), refused(code), code)
  await cancel(SALARY)
  await assert.rejects(
    tie(await written(), { reservesCommitmentId: SALARY }),
    refused('reserve_needs_expense'),
  )
})

test('what belongs to someone else is refused like what does not exist, and nothing is written', async () => {
  const paid = await written()
  for (const [code, said] of [
    ['claim_not_found', { refund: { shareId: THEIR_SHARE } }],
    ['claim_not_found', { refund: { shareId: MISSING } }],
    ['movement_not_found', { refund: { movementId: THEIR_DINNER } }],
    ['movement_not_found', { refund: { movementId: MISSING } }],
    ['commitment_not_found', { reservesCommitmentId: THEIR_GYM }],
    ['commitment_not_found', { reservesCommitmentId: MISSING }],
  ] as const) {
    // Outside a transaction: what is written before the refusal would stay.
    await assert.rejects(tieIncome(db(), OWNER, paid, said, { paysInvoice: false }), refused(code), code)
    assert.deepEqual(await linksOf(paid.id), NONE)
  }
  for (const gone of [THEIR_INCOME, MISSING]) {
    await assert.rejects(untie(db(), OWNER, gone), refused('movement_not_found'))
    await assert.rejects(releaseMovement(db(), OWNER, gone), refused('movement_not_found'))
  }
  await assert.rejects(releaseMovement(db(), OWNER, THEIR_DINNER), refused('movement_not_found'))
  for (const gone of [THEIR_SHARE, MISSING])
    await assert.rejects(refundDefaults(db(), OWNER, gone, {}, TODAY), refused('claim_not_found'))
  assert.deepEqual(await linksOf(THEIR_INCOME), { ...NONE, refundsShareId: THEIR_SHARE })
})

test('an income taken off its share or its reserve is a plain one again, and one tied to nothing stays so', async () => {
  for (const said of [{ refund: { shareId: LEA_ON_DINNER } }, { reservesCommitmentId: GYM }]) {
    const paid = await written()
    await tie(paid, said)
    for (let times = 0; times < 2; times++) {
      await inTransaction((tx) => untie(tx, OWNER, paid.id))
      assert.deepEqual(await linksOf(paid.id), NONE)
    }
  }
  // The share it paid back is owed again.
  assert.deepEqual(await owedOn(DINNER), [[LEA, '30.00', '0.00']])
})

const defaults = (shareId: string, said: Parameters<typeof refundDefaults>[3] = {}) =>
  inTransaction((tx) => refundDefaults(tx, OWNER, shareId, said, TODAY))

test('a refund is what is still owed, on the account that paid, on the day of the purchase unless a day is said', async () => {
  const dinner = { amount: '30.00', sourceActorId: LEA, targetAccountId: CHECKING }
  // Bought with a deferred card: the day of the purchase, and not of its debit.
  assert.deepEqual(await defaults(LEA_ON_DINNER), { ...dinner, happenedOn: '2026-02-01' })
  assert.deepEqual(await defaults(LEA_ON_DINNER, { amount: '12.5', on: TODAY }), {
    ...dinner,
    amount: '12.5',
    happenedOn: TODAY,
  })
  await tie(await written({ amount: 9.99 }), { refund: { shareId: LEA_ON_DINNER } })
  assert.equal((await defaults(LEA_ON_DINNER)).amount, '20.01')

  const { links } = await tie(await written({ amount: 20 }), { refund: { movementId: TRAIN } })
  await db()`update recoveries.advance_share set amount = 50 where id = ${links.refundsShareId}`
  assert.deepEqual(await defaults(links.refundsShareId!), {
    ...{ happenedOn: '2026-02-02', amount: '30.00' },
    ...{ sourceActorId: LEA, targetAccountId: JOINT },
  })
})

test('a refund of the total of a financing lands today, on the account it hits today', async () => {
  const onLaptop = { amount: '300.00', sourceActorId: LEA }
  const movedOn = (on: string) => db()`
    insert into commitments.commitment_event (commitment_id, occurred_on, type, account_id)
    values (${LAPTOP}, ${on}, 'account_changed', ${JOINT})
  `
  await movedOn('2026-03-16')
  assert.deepEqual(await defaults(LEA_ON_LAPTOP), {
    ...onLaptop,
    happenedOn: TODAY,
    targetAccountId: CHECKING,
  })
  // The account of the current day, whatever day the money came in.
  await movedOn('2026-03-15')
  assert.deepEqual(await defaults(LEA_ON_LAPTOP, { on: day('2026-01-20') }), {
    ...onLaptop,
    ...{ happenedOn: '2026-01-20', targetAccountId: JOINT },
  })
})

test('a share back in full has nothing left to refund, whatever amount is said, and neither has an amount of nothing', async () => {
  for (const amount of ['0', '-5'])
    await assert.rejects(defaults(LEA_ON_DINNER, { amount }), refused('advance_settled'), amount)
  await tie(await written({ amount: 30 }), { refund: { shareId: LEA_ON_DINNER } })
  for (const said of [{}, { amount: '30' }])
    await assert.rejects(defaults(LEA_ON_DINNER, said), refused('advance_settled'))
  await db()`update recoveries.advance_share set amount = 10 where id = ${LEA_ON_DINNER}`
  await assert.rejects(defaults(LEA_ON_DINNER), refused('advance_settled'))
})

test('a share written off can still be refunded', async () => {
  await db()`update recoveries.advance_share set closed = true where id = ${LEA_ON_DINNER}`
  assert.equal((await defaults(LEA_ON_DINNER)).amount, '30.00')
  await tie(await written(), { refund: { shareId: LEA_ON_DINNER } })
})

test('a movement about to be deleted loses its shares, their plans and its own link', async () => {
  await db()`
    insert into recoveries.advance_share_installment (share_id, position, due_on, amount)
    values (${LEA_ON_DINNER}, 1, '2026-05-01', 30)
  `
  const paid = await written()
  await tie(paid, { refund: { shareId: LEA_ON_LAPTOP } })
  for (const movementId of [DINNER, paid.id, TRAIN])
    await inTransaction((tx) => releaseMovement(tx, OWNER, movementId))
  assert.deepEqual(await linksOf(paid.id), NONE)
  const left = await db()<
    { id: string }[]
  >`select id from recoveries.advance_share where user_id = ${OWNER} order by id`
  assert.deepEqual(
    left.map((share) => share.id),
    [LEA_ON_LAPTOP, LEA_ON_GYM],
  )
  // The database refuses to delete an expense a share is still owed on.
  await db()`delete from ledger.movement where id in ${db()([DINNER, paid.id, TRAIN])}`
})

test('an expense whose share was paid back is not released, and keeps its shares and their refunds', async () => {
  const paid = await written()
  await tie(paid, { refund: { shareId: LEA_ON_DINNER } })
  await assert.rejects(
    inTransaction((tx) => releaseMovement(tx, OWNER, DINNER)),
    refused('refunded_movement'),
  )
  assert.deepEqual(await owedOn(DINNER), [[LEA, '30.00', '20.00']])
  assert.deepEqual(await linksOf(paid.id), { ...NONE, refundsShareId: LEA_ON_DINNER })
})

const TIMEOUT = { timeout: 20_000 }

/** What `second` gives, started while `first` holds what it wrote, and let through once it waits. */
async function meanwhile<T>(
  first: (tx: Executor) => Promise<unknown>,
  second: (tx: Executor) => Promise<T>,
): Promise<PromiseSettledResult<T>> {
  let started: Promise<PromiseSettledResult<T>[]> | undefined
  await inTransaction(async (tx) => {
    const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
    await first(tx)
    let ended = false
    started = Promise.allSettled([inTransaction(second).finally(() => (ended = true))])
    for (let waits = false; !waits && !ended; )
      [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (select from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid))) as waits
      `
  })
  const [result] = (await started) ?? []
  return result ?? assert.fail('the second one never started')
}

function refusedBy(result: PromiseSettledResult<unknown>, code: RefusalCode): void {
  assert.equal(result.status, 'rejected', `not refused: ${code} was expected`)
  assert.ok(refused(code)(result.reason), String(result.reason))
}

/** An income tied to an expense: a gesture holds both before it calls the module. */
const paysBack = (income: LedgerMovement, movementId: string) => async (tx: Executor) => {
  await holdMovements(tx, OWNER, [income.id, movementId])
  return await tieIncome(tx, OWNER, income, { refund: { movementId } }, { paysInvoice: false })
}

test('two people paying back the same expense at once never owe more than it together', TIMEOUT, async () => {
  const fromLea = await written({ amount: 40 })
  const fromMarc = await written({ amount: 40, sourceActorId: MARC })
  refusedBy(await meanwhile(paysBack(fromLea, TRAIN), paysBack(fromMarc, TRAIN)), 'advance_amount_too_large')
  assert.deepEqual(await owedOn(TRAIN), [[LEA, '40.00', '40.00']])
  assert.deepEqual(await linksOf(fromMarc.id), NONE)
})

/** What writes the income that pays a share back, from its id alone. */
const refund = (shareId: string) => async (tx: Executor) => {
  const { amount, sourceActorId, targetAccountId } = await refundDefaults(tx, OWNER, shareId, {}, TODAY)
  const income = await written(
    { amount: Number(amount), sourceActorId: sourceActorId!, targetAccountId: targetAccountId! },
    tx,
  )
  return await tieIncome(tx, OWNER, income, { refund: { shareId } }, { paysInvoice: false })
}

test('a share refunded twice at once is back in full, and the second refund says so', TIMEOUT, async () => {
  refusedBy(await meanwhile(refund(LEA_ON_DINNER), refund(LEA_ON_DINNER)), 'advance_settled')
  assert.deepEqual(await owedOn(DINNER), [[LEA, '30.00', '30.00']])
})

test('an expense is not deleted under the refund that arrives meanwhile', TIMEOUT, async () => {
  const deletion = async (tx: Executor) => {
    await holdMovements(tx, OWNER, [DINNER])
    await releaseMovement(tx, OWNER, DINNER)
    await tx`delete from ledger.movement where id = ${DINNER}`
  }
  refusedBy(await meanwhile(refund(LEA_ON_DINNER), deletion), 'refunded_movement')
  assert.deepEqual(await owedOn(DINNER), [[LEA, '30.00', '30.00']])

  // The other way round, the refund finds nothing left to pay back.
  await db()`delete from recoveries.refund where share_id = ${LEA_ON_DINNER}`
  refusedBy(await meanwhile(deletion, refund(LEA_ON_DINNER)), 'claim_not_found')
})

test('a refund sees the share lowered while it waited', TIMEOUT, async () => {
  const income = await written({ amount: 30 })
  const lowered = async (tx: Executor) => {
    await holdShares(tx, OWNER, { ids: [LEA_ON_DINNER] })
    await tx`update recoveries.advance_share set amount = 10 where id = ${LEA_ON_DINNER}`
  }
  refusedBy(await meanwhile(lowered, paysBack(income, DINNER)), 'refund_above_share')
})

test(
  'two corrections of the same income at once: the second one reads the link the first one gave it',
  TIMEOUT,
  async () => {
    const income = await written()
    const corrected = (said: IncomeSaid) => async (tx: Executor) => {
      await holdMovements(tx, OWNER, [income.id])
      return await tieIncome(tx, OWNER, income, said, { paysInvoice: false, before: income })
    }
    const kept = { ...NONE, refundsShareId: LEA_ON_DINNER }
    assert.deepEqual(await meanwhile(corrected({ refund: { shareId: LEA_ON_DINNER } }), corrected({})), {
      status: 'fulfilled',
      value: { links: kept, changed: false },
    })
    await inTransaction(corrected({ refund: null }))
    refusedBy(
      await meanwhile(
        corrected({ refund: { shareId: LEA_ON_DINNER } }),
        corrected({ reservesCommitmentId: GYM }),
      ),
      'reserve_or_refund',
    )
    assert.deepEqual(await linksOf(income.id), kept)
  },
)
