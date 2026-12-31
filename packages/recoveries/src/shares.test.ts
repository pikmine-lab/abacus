import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { commitmentOf } from '@abacus/commitments'
import type { CalendarDate } from '@abacus/kernel'
import { getMovements, type LedgerMovement } from '@abacus/ledger'
import { closeDb, db, type Executor, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { holdShares, plansOf, sharesOn } from './rows.ts'
import {
  checkSharesAfterPrice,
  closeShare,
  createShares,
  reassignDebtor,
  removeShare,
  type SchedulePlan,
  type SharesSaid,
  setCommitmentShares,
  setMovementShares,
  setShareSchedule,
} from './shares.ts'
import { claimState, shareProgress } from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'shares-owner'
const STRANGER = 'shares-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const MISSING = id(0)
const CHECKING = id(1)
const SAVINGS = id(2)
const THEIR_CHECKING = id(3)
const SHOP = id(4)
const LEA = id(5)
const MARC = id(6)
const THEIR_FRIEND = id(7)
const SOFA = id(11)
const PHONE = id(12)
const RENT_RECEIVED = id(13)
const PLACEMENT = id(14)
const LAPTOP_IN_DOLLARS = id(15)
const CLOUD_IN_DOLLARS = id(16)
const THEIR_PHONE = id(17)
const DINNER = id(21)
const SALARY = id(22)
const TRANSFER = id(23)
const SOFA_PAID = id(24)
const CLOUD_PAID = id(25)
const PHONE_PAID = id(26)
const THEIR_DINNER = id(27)
const THEIR_SHARE = id(31)
const THEIR_RULE = id(32)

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
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment'), ('${SAVINGS}', '${OWNER}', 'Shares', 'investment'),
        ('${THEIR_CHECKING}', '${STRANGER}', 'Everyday', 'payment');
      insert into ledger.actor (id, user_id, name) values
        ('${SHOP}', '${OWNER}', 'Shop'), ('${LEA}', '${OWNER}', 'Lea'), ('${MARC}', '${OWNER}', 'Marc'),
        ('${THEIR_FRIEND}', '${STRANGER}', 'Friend');
      insert into commitments.commitment (id, user_id, kind, direction, label, actor_id, account_id, target_account_id,
                                          target_account_behavior, amount, currency, period_unit, next_due_on,
                                          installments_total, total_amount) values
        ('${SOFA}', '${OWNER}', 'financing', 'outgoing', 'Sofa', '${SHOP}', '${CHECKING}', null, null, 100, 'EUR', 'month', '2026-03-10', 3, 300),
        ('${PHONE}', '${OWNER}', 'subscription', 'outgoing', 'Phone', '${SHOP}', '${CHECKING}', null, null, 20, 'EUR', 'month', '2026-03-01', null, null),
        ('${RENT_RECEIVED}', '${OWNER}', 'subscription', 'incoming', 'Rent', '${LEA}', '${CHECKING}', null, null, 500, 'EUR', 'month', '2026-03-01', null, null),
        ('${PLACEMENT}', '${OWNER}', 'investment_plan', 'outgoing', 'Fund', null, '${CHECKING}', '${SAVINGS}', 'investment', 50, 'EUR', 'month', '2026-03-01', null, null),
        ('${LAPTOP_IN_DOLLARS}', '${OWNER}', 'financing', 'outgoing', 'Laptop', '${SHOP}', '${CHECKING}', null, null, 100, 'USD', 'month', '2026-03-10', 1, 100),
        ('${CLOUD_IN_DOLLARS}', '${OWNER}', 'subscription', 'outgoing', 'Cloud', '${SHOP}', '${CHECKING}', null, null, 10, 'USD', 'month', '2026-03-01', null, null),
        ('${THEIR_PHONE}', '${STRANGER}', 'subscription', 'outgoing', 'Phone', '${THEIR_FRIEND}', '${THEIR_CHECKING}', null, null, 20, 'EUR', 'month', '2026-03-01', null, null);
      insert into ledger.movement (id, user_id, happened_on, amount, original_amount, original_currency,
                                   source_account_id, source_actor_id, target_account_id, target_actor_id) values
        ('${DINNER}', '${OWNER}', '2026-02-01', 90, null, null, '${CHECKING}', null, null, '${SHOP}'),
        ('${SALARY}', '${OWNER}', '2026-02-02', 2000, null, null, null, '${SHOP}', '${CHECKING}', null),
        ('${TRANSFER}', '${OWNER}', '2026-02-03', 50, null, null, '${CHECKING}', null, '${SAVINGS}', null),
        ('${SOFA_PAID}', '${OWNER}', '2026-02-10', 100, null, null, '${CHECKING}', null, null, '${SHOP}'),
        ('${CLOUD_PAID}', '${OWNER}', '2026-02-11', 9.17, 10, 'USD', '${CHECKING}', null, null, '${SHOP}'),
        ('${PHONE_PAID}', '${OWNER}', '2026-02-12', 20, null, null, '${CHECKING}', null, null, '${SHOP}'),
        ('${THEIR_DINNER}', '${STRANGER}', '2026-02-01', 30, null, null, '${THEIR_CHECKING}', null, null, '${THEIR_FRIEND}');
      insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id) values
        ('${SOFA}', 1, '2026-02-10', 100, '${SOFA_PAID}'), ('${SOFA}', 2, '2026-03-10', 100, null),
        ('${SOFA}', 3, '2026-04-10', 100, null), ('${LAPTOP_IN_DOLLARS}', 1, '2026-03-10', 100, null);
      insert into recoveries.advance_share (id, user_id, movement_id, commitment_id, per_occurrence, debtor_actor_id, amount) values
        ('${THEIR_SHARE}', '${STRANGER}', '${THEIR_DINNER}', null, false, '${THEIR_FRIEND}', 30),
        ('${THEIR_RULE}', '${STRANGER}', null, '${THEIR_PHONE}', true, '${THEIR_FRIEND}', 10);
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

const refused = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const movementOf = async (movementId: string, sql: Executor = db()): Promise<LedgerMovement> =>
  (await getMovements(sql, OWNER, [movementId]))[0] ?? assert.fail(`no movement ${movementId}`)
const commitment = (commitmentId: string) => commitmentOf(db(), OWNER, commitmentId, TODAY)

const owes = (debtorActorId: string, amount: string): SharesSaid => ({ debtorActorId, amount })
const ofEach = (debtorActorId: string, amount: string) => ({ debtorActorId, amount, perOccurrence: true })
const ofTotal = (debtorActorId: string, amount: string) => ({ debtorActorId, amount, perOccurrence: false })

/** States the shares of an expense, as a gesture does. */
const share = async (movementId: string, shares: readonly SharesSaid[], sql?: Executor) => {
  const movement = await movementOf(movementId)
  const state = (tx: Executor) => setMovementShares(tx, OWNER, movement, shares, movement)
  await (sql ? state(sql) : inTransaction(state))
}
const shareCommitment = async (commitmentId: string, shares: Parameters<typeof setCommitmentShares>[3]) => {
  const shared = await commitment(commitmentId)
  await inTransaction((tx) => setCommitmentShares(tx, OWNER, shared, shares, TODAY))
}

type Object = { movementIds?: string[]; commitmentIds?: string[] }
/** Who owes what on something, in the order it was stated. */
const owedOn = async (on: Object) =>
  (await sharesOn(db(), OWNER, on)).map((said) => [said.debtorActorId, said.amount])
const shareOn = async (on: Object, debtor: string) =>
  (await sharesOn(db(), OWNER, on)).find(({ debtorActorId }) => debtorActorId === debtor) ??
  assert.fail('no such share')
const ON_DINNER = { movementIds: [DINNER] }

/**
 * An income that pays a share back, with the column of the movement as packages/core
 * keeps it: a share dropped while that column names it fails when the transaction ends.
 */
async function payBack(tx: Executor, shareId: string, from: string, amount: string): Promise<string> {
  const [income] = await tx<[{ id: string }]>`
    insert into ledger.movement (user_id, happened_on, amount, source_actor_id, target_account_id, refunds_share_id)
    values (${OWNER}, '2026-02-20', ${amount}, ${from}, ${CHECKING}, ${shareId}) returning id
  `
  await tx`insert into recoveries.refund (movement_id, share_id) values (${income.id}, ${shareId})`
  return income.id
}

/** Drops a share as its gesture does: the columns of the incomes it gives back are emptied after it. */
const remove = (shareId: string, userId = OWNER) =>
  inTransaction(async (tx) => {
    const incomes = await removeShare(tx, userId, shareId)
    await tx`update ledger.movement set refunds_share_id = null where id = any(${incomes})`
    return incomes
  })
const plan = (shareId: string, said: SchedulePlan | null) =>
  inTransaction((tx) => setShareSchedule(tx, OWNER, shareId, said))
const planOf = async (shareId: string) => (await plansOf(db(), OWNER, [shareId])).get(shareId) ?? []

test('the shares never add up to more than what left the account, nor name a person twice', async () => {
  await assert.rejects(
    share(DINNER, [owes(LEA, '50'), owes(MARC, '40.01')]),
    refused('advance_amount_too_large'),
  )
  await assert.rejects(share(DINNER, [owes(LEA, '20'), owes(LEA, '20')]), refused('share_debtor_repeated'))
  assert.deepEqual(await owedOn(ON_DINNER), [])
  // Covering it all is valid: the bill was paid entirely for others.
  await share(DINNER, [owes(MARC, '50'), owes(LEA, '40')])
  assert.deepEqual(await owedOn(ON_DINNER), [
    [MARC, '50.00'],
    [LEA, '40.00'],
  ])
})

test('a share names who owes it and an amount of a cent at least, once rounded', async () => {
  for (const [code, said] of [
    ['advance_needs_actor', owes('', '10')],
    ['advance_needs_amount', owes(LEA, '')],
    ['advance_needs_amount', owes(LEA, 'NaN')],
    ['advance_needs_amount', owes(LEA, '1e1')],
    ['advance_amount_invalid', owes(LEA, '0')],
    ['advance_amount_invalid', owes(LEA, '-5')],
    ['advance_amount_invalid', owes(LEA, '0.004')],
  ] as const)
    await assert.rejects(share(DINNER, [said]), refused(code), JSON.stringify(said))
  await share(DINNER, [owes(LEA, '0.005')])
  assert.deepEqual(await owedOn(ON_DINNER), [[LEA, '0.01']])
  // Lowered to nothing, it is no share either: it is left out instead.
  await assert.rejects(share(DINNER, [owes(LEA, '0.004')]), refused('advance_amount_invalid'))
})

test('of two faults, the one read first is the one that always was', async () => {
  for (const [code, movementId, shares] of [
    ['advance_is_expense', SALARY, [owes(MISSING, '10')]],
    ['actor_not_found', DINNER, [owes(LEA, '-5'), owes(MISSING, '10')]],
    ['advance_amount_invalid', DINNER, [owes(LEA, '-5'), owes(LEA, '500')]],
    ['share_debtor_repeated', DINNER, [owes(LEA, '0.004'), owes(LEA, '500')]],
    ['advance_amount_too_large', DINNER, [owes(LEA, '0.004'), owes(MARC, '500')]],
  ] as const)
    await assert.rejects(share(movementId, shares), refused(code), code)
})

test('only an expense is owed back, and one that is shared stays an expense', async () => {
  for (const movementId of [SALARY, TRANSFER])
    await assert.rejects(share(movementId, [owes(LEA, '10')]), refused('advance_is_expense'))
  // Nothing owed on it, there is nothing to refuse.
  await share(SALARY, [])

  await share(DINNER, [owes(LEA, '30')])
  const before = await movementOf(DINNER)
  await db()`
    update ledger.movement set target_actor_id = null, target_account_id = ${SAVINGS} where id = ${DINNER}
  `
  const movement = await movementOf(DINNER)
  await assert.rejects(
    inTransaction((tx) => setMovementShares(tx, OWNER, movement, undefined, before)),
    refused('advance_is_expense'),
  )
})

test('restating who owes what keeps the shares that stay, adds the new ones and drops the others', async () => {
  await share(DINNER, [owes(LEA, '30'), owes(MARC, '20')])
  const lea = await shareOn(ON_DINNER, LEA)
  await payBack(db(), lea.id, LEA, '10')
  await plan(lea.id, { lines: [{ dueOn: day('2026-05-01'), amount: '30' }] })

  await share(DINNER, [owes(SHOP, '5'), owes(LEA, '30.00')])
  assert.deepEqual(await owedOn(ON_DINNER), [
    [LEA, '30.00'],
    [SHOP, '5.00'],
  ])
  assert.deepEqual(await shareOn(ON_DINNER, LEA), { ...lea, refunded: '10.00', lastRefundedOn: '2026-02-20' })
  assert.deepEqual(await planOf(lea.id), [{ dueOn: '2026-05-01', amount: '30.00' }])

  // Said nothing of, they stay.
  const movement = await movementOf(DINNER)
  await inTransaction((tx) => setMovementShares(tx, OWNER, movement, undefined))
  assert.equal((await owedOn(ON_DINNER)).length, 2)
})

test('a list drops no share something came back on, nor lowers it below that', async () => {
  await share(DINNER, [owes(LEA, '30'), owes(MARC, '30')])
  await payBack(db(), (await shareOn(ON_DINNER, LEA)).id, LEA, '20')
  await assert.rejects(share(DINNER, [owes(MARC, '30')]), refused('advance_has_refund'))
  await assert.rejects(share(DINNER, []), refused('advance_has_refund'))
  await assert.rejects(
    share(DINNER, [owes(LEA, '19.99'), owes(MARC, '30')]),
    refused('advance_below_refunds'),
  )
  await share(DINNER, [owes(LEA, '20')])
  assert.deepEqual(await owedOn(ON_DINNER), [[LEA, '20.00']])
})

test('a plan says what comes next and what is late, against all that came back', async () => {
  await share(DINNER, [owes(LEA, '60')])
  const { id: lea } = await shareOn(ON_DINNER, LEA)
  await plan(lea, { count: 3, firstDueOn: day('2026-08-01') })
  await payBack(db(), lea, LEA, '25')
  const on = async (today: string) =>
    shareProgress(await shareOn(ON_DINNER, LEA), await planOf(lea), day(today))
  // The first of three payments of 20 is covered, and 15 is left of the second.
  const nextDue = { dueOn: '2026-09-01', amount: '15.00' }
  assert.deepEqual(await on('2026-08-20'), { nextDue, late: '0.00' })
  assert.deepEqual(await on('2026-10-15'), { nextDue, late: '35.00' })
  await plan(lea, null)
  assert.deepEqual(await on('2026-10-15'), { nextDue: null, late: '0.00' })
})

test('a planned share keeps its amount until its plan is dropped or stated again', async () => {
  await share(DINNER, [owes(LEA, '60')])
  const { id: lea } = await shareOn(ON_DINNER, LEA)
  await plan(lea, { count: 3, firstDueOn: day('2026-08-01') })
  for (const amount of ['50', '70'])
    await assert.rejects(share(DINNER, [owes(LEA, amount)]), refused('share_has_schedule'))
  await plan(lea, null)
  assert.deepEqual(await planOf(lea), [])
  await share(DINNER, [owes(LEA, '50')])
  assert.deepEqual(await owedOn(ON_DINNER), [[LEA, '50.00']])
})

/** What a correction leaves of an expense: the shares are checked against it once it is written. */
async function corrected(edit: Partial<Pick<LedgerMovement, 'amount' | 'note'>>, shares?: SharesSaid[]) {
  await inTransaction(async (tx) => {
    const before = await movementOf(DINNER, tx)
    await tx`update ledger.movement set ${tx(edit)} where id = ${DINNER}`
    await setMovementShares(tx, OWNER, await movementOf(DINNER, tx), shares, before)
  })
}

test('an expense is not corrected below what is owed of it', async () => {
  await share(DINNER, [owes(LEA, '30'), owes(MARC, '30')])
  await assert.rejects(corrected({ amount: '59.99' }), refused('advance_amount_too_large'))
  await corrected({ amount: '60' })
  // Both at once: the shares are held against what the expense becomes.
  await corrected({ amount: '40' }, [owes(LEA, '20'), owes(MARC, '20')])
  assert.deepEqual(await owedOn(ON_DINNER), [
    [LEA, '20.00'],
    [MARC, '20.00'],
  ])
})

test('shares already above their expense stay correctable: only what takes more of it is refused', async () => {
  await db()`update ledger.movement set amount = 60 where id = ${DINNER}`
  await db()`
    insert into recoveries.advance_share (user_id, movement_id, debtor_actor_id, amount)
    values (${OWNER}, ${DINNER}, ${LEA}, 40), (${OWNER}, ${DINNER}, ${MARC}, 40)
  `
  const TOO_LARGE = refused('advance_amount_too_large')
  await corrected({ note: 'With the tip' })
  await corrected({ note: 'Restated as they are' }, [owes(LEA, '40'), owes(MARC, '40')])
  await corrected({ amount: '65' })
  await assert.rejects(corrected({ amount: '64' }), TOO_LARGE)
  await assert.rejects(share(DINNER, [owes(LEA, '41'), owes(MARC, '39')]), TOO_LARGE)
  await assert.rejects(share(DINNER, [owes(LEA, '40'), owes(SHOP, '40')]), TOO_LARGE)
  // Without what the expense was, nothing says that it did not change.
  const movement = await movementOf(DINNER)
  await assert.rejects(setMovementShares(db(), OWNER, movement, undefined), TOO_LARGE)

  await share(DINNER, [owes(LEA, '40'), owes(MARC, '30')])
  assert.deepEqual(await owedOn(ON_DINNER), [
    [LEA, '40.00'],
    [MARC, '30.00'],
  ])
  await share(DINNER, [owes(MARC, '30')])
  assert.deepEqual(await owedOn(ON_DINNER), [[MARC, '30.00']])
})

test('an installment of a financing owed on its total only leaves the rest of it to share', async () => {
  // Lea owes a third of the sofa, and so a third of each installment: 66.67 is left of this one.
  await shareCommitment(SOFA, [ofTotal(LEA, '100')])
  await assert.rejects(share(SOFA_PAID, [owes(MARC, '66.68')]), refused('advance_amount_too_large'))
  await share(SOFA_PAID, [owes(MARC, '66.67')])
  // What is owed of each installment is a rule for the next ones, and takes nothing of one already paid.
  await shareCommitment(SOFA, [ofTotal(LEA, '100'), ofEach(SHOP, '10')])
  await share(SOFA_PAID, [])
  await share(SOFA_PAID, [owes(MARC, '66.67')])
  await shareCommitment(SOFA, [ofTotal(LEA, '300')])
  await share(SOFA_PAID, [owes(MARC, '50')])
  await share(SOFA_PAID, [])
  await assert.rejects(share(SOFA_PAID, [owes(MARC, '0.01')]), refused('advance_amount_too_large'))
})

test('each occurrence of a commitment is shared up to its price, and only one that is an expense', async () => {
  await assert.rejects(shareCommitment(PHONE, [ofEach(LEA, '20.01')]), refused('advance_amount_too_large'))
  await shareCommitment(PHONE, [ofEach(LEA, '15'), ofEach(MARC, '5')])
  assert.deepEqual(await owedOn({ commitmentIds: [PHONE] }), [
    [LEA, '15.00'],
    [MARC, '5.00'],
  ])
  assert.ok((await sharesOn(db(), OWNER, { commitmentIds: [PHONE] })).every((rule) => rule.perOccurrence))
  for (const notAnExpense of [RENT_RECEIVED, PLACEMENT])
    await assert.rejects(shareCommitment(notAnExpense, [ofEach(LEA, '1')]), refused('advance_is_expense'))
  await shareCommitment(RENT_RECEIVED, [])
  await shareCommitment(PHONE, undefined)
  await shareCommitment(PHONE, [])
  assert.deepEqual(await owedOn({ commitmentIds: [PHONE] }), [])
})

test('only the total of a financing in euros is owed, up to that total', async () => {
  await assert.rejects(shareCommitment(PHONE, [ofTotal(LEA, '5')]), refused('claim_needs_financing'))
  await assert.rejects(shareCommitment(LAPTOP_IN_DOLLARS, [ofTotal(LEA, '5')]), refused('claim_needs_eur'))
  await shareCommitment(LAPTOP_IN_DOLLARS, [ofEach(LEA, '5')])
  await assert.rejects(
    shareCommitment(SOFA, [ofTotal(LEA, '200'), ofTotal(MARC, '100.01')]),
    refused('advance_amount_too_large'),
  )
  await assert.rejects(
    shareCommitment(SOFA, [ofTotal(LEA, '10'), ofEach(LEA, '10')]),
    refused('share_debtor_repeated'),
  )
  await assert.rejects(shareCommitment(SOFA, [ofTotal(MISSING, '10')]), refused('actor_not_found'))
  await shareCommitment(SOFA, [ofTotal(LEA, '200'), ofTotal(MARC, '100')])
})

test('what is owed of each installment and of the total never passes an installment', async () => {
  // A third of the total takes 33.33 of each installment of 100.
  await assert.rejects(
    shareCommitment(SOFA, [ofTotal(LEA, '100'), ofEach(MARC, '66.68')]),
    refused('advance_amount_too_large'),
  )
  await shareCommitment(SOFA, [ofTotal(LEA, '100'), ofEach(MARC, '66.67')])

  // The schedule is revised under them: they are held against it as it now is.
  await db()`update commitments.financing_installment set amount = 99 where commitment_id = ${SOFA} and position = 3`
  await db()`update commitments.commitment set total_amount = 299 where id = ${SOFA}`
  await assert.rejects(shareCommitment(SOFA, undefined), refused('advance_amount_too_large'))
  // Already above, they can still be lowered, step by step.
  await assert.rejects(
    shareCommitment(SOFA, [ofTotal(LEA, '101'), ofEach(MARC, '66.67')]),
    refused('advance_amount_too_large'),
  )
  await shareCommitment(SOFA, [ofTotal(LEA, '100'), ofEach(MARC, '66.66')])
  await shareCommitment(SOFA, [ofTotal(LEA, '100'), ofEach(MARC, '65')])
  await shareCommitment(SOFA, undefined)
})

test('a person who owed on each installment and now owes on the total has one share', async () => {
  await shareCommitment(SOFA, [ofEach(LEA, '40')])
  const { id: rule } = await shareOn({ commitmentIds: [SOFA] }, LEA)
  await shareCommitment(SOFA, [ofTotal(LEA, '120')])
  const [claim, ...others] = await sharesOn(db(), OWNER, { commitmentIds: [SOFA] })
  assert.deepEqual([claim?.amount, claim?.perOccurrence, others.length], ['120.00', false, 0])
  assert.notEqual(claim?.id, rule)
  await payBack(db(), claim!.id, LEA, '50')
  await assert.rejects(shareCommitment(SOFA, [ofEach(LEA, '40')]), refused('advance_has_refund'))
})

test('an occurrence carries the share each person owes of it, at the rate it was paid at', async () => {
  const confirmed = async (commitmentId: string, movementId: string) => {
    const movement = await movementOf(movementId)
    await inTransaction((tx) => createShares(tx, OWNER, commitmentId, movement))
  }
  await confirmed(PHONE, PHONE_PAID)
  assert.deepEqual(await owedOn({ movementIds: [PHONE_PAID] }), [])

  await shareCommitment(PHONE, [ofEach(MARC, '15'), ofEach(LEA, '5')])
  await confirmed(PHONE, PHONE_PAID)
  assert.deepEqual(await owedOn({ movementIds: [PHONE_PAID] }), [
    [MARC, '15.00'],
    [LEA, '5.00'],
  ])

  // 9.17 € for 10 $: 3.25 $ come to 2.98025 €, and 5 $ to 4.585 €, whose half cent goes up.
  await shareCommitment(CLOUD_IN_DOLLARS, [ofEach(LEA, '3.25'), ofEach(MARC, '5')])
  await confirmed(CLOUD_IN_DOLLARS, CLOUD_PAID)
  assert.deepEqual(await owedOn({ movementIds: [CLOUD_PAID] }), [
    [LEA, '2.98'],
    [MARC, '4.59'],
  ])

  // The total of a financing is owed once, not again on each of its installments.
  await shareCommitment(SOFA, [ofTotal(LEA, '60')])
  await confirmed(SOFA, SOFA_PAID)
  assert.deepEqual(await owedOn({ movementIds: [SOFA_PAID] }), [])
})

test('shares of a whole occurrence in another currency never come to more than what was paid', async () => {
  const ZOE = id(8)
  await db()`insert into ledger.actor (id, user_id, name) values (${ZOE}, ${OWNER}, 'Zoe')`
  /** What each owes once the occurrence is paid, of `billed` dollars that came to `paid` euros. */
  const inEuros = async (shares: string[], paid: string, billed = '10') => {
    await db()`delete from recoveries.advance_share where movement_id = ${CLOUD_PAID}`
    await db()`update ledger.movement set amount = ${paid}, original_amount = ${billed} where id = ${CLOUD_PAID}`
    await shareCommitment(CLOUD_IN_DOLLARS, [])
    await shareCommitment(
      CLOUD_IN_DOLLARS,
      shares.map((amount, rank) => ofEach([LEA, MARC, ZOE, SHOP][rank]!, amount)),
    )
    const movement = await movementOf(CLOUD_PAID)
    await inTransaction((tx) => createShares(tx, OWNER, CLOUD_IN_DOLLARS, movement))
    return (await owedOn({ movementIds: [CLOUD_PAID] })).map(([, amount]) => amount)
  }
  // Each half is 4.265 €: both going up, they would come to 8.54.
  assert.deepEqual(await inEuros(['5', '5'], '8.53'), ['4.27', '4.26'])
  // Four times 2.135 €: two cents too many, taken from two shares.
  assert.deepEqual(await inEuros(['2.5', '2.5', '2.5', '2.5'], '8.54'), ['2.14', '2.14', '2.13', '2.13'])
  // The last one is owed a cent, and keeps it.
  assert.deepEqual(await inEuros(['5', '4.99', '0.01'], '8.53'), ['4.27', '4.25', '0.01'])
  // Nothing too much: each keeps its own rounding.
  assert.deepEqual(await inEuros(['5', '4.9'], '8.53'), ['4.27', '4.18'])

  // A cent does not split in two, and more was owed than what was billed.
  await assert.rejects(inEuros(['5', '5'], '0.01'), refused('advance_amount_too_large'))
  await assert.rejects(inEuros(['5', '5'], '8.53', '9.99'), refused('advance_amount_too_large'))
})

test('an occurrence paid less than what others owe of it is refused', async () => {
  await shareCommitment(PHONE, [ofEach(MARC, '15')])
  await db()`update ledger.movement set amount = 14.99 where id = ${PHONE_PAID}`
  const movement = await movementOf(PHONE_PAID)
  await assert.rejects(
    inTransaction((tx) => createShares(tx, OWNER, PHONE, movement)),
    refused('advance_amount_too_large'),
  )
})

test('a new price stays above what is owed of each occurrence, in the same currency', async () => {
  const before = await commitment(PHONE)
  const priced = (amount: string, currency = 'EUR', from = before) =>
    checkSharesAfterPrice(db(), OWNER, from, { ...from, amount, currency })
  // Nobody owes any of it: the price is free.
  await priced('1', 'USD')
  await shareCommitment(PHONE, [ofEach(LEA, '10'), ofEach(MARC, '5')])
  await priced('15.00')
  await assert.rejects(priced('14.99'), refused('refund_share_above_price'))
  await assert.rejects(priced('14.99', 'USD'), refused('refund_share_keeps_currency'))
  // Already below, a price that does not go down is not what is wrong.
  const cheap = { ...before, amount: '12.00' }
  await priced('12.00', 'EUR', cheap)
  await priced('13.00', 'EUR', cheap)
  await assert.rejects(priced('11.99', 'EUR', cheap), refused('refund_share_above_price'))
})

test('a share dropped by name gives its refunds back as incomes', async () => {
  await share(DINNER, [owes(LEA, '30'), owes(MARC, '30')])
  const [lea, marc] = await sharesOn(db(), OWNER, ON_DINNER)
  const incomes = [await payBack(db(), lea!.id, LEA, '10'), await payBack(db(), lea!.id, LEA, '20')]
  const other = await payBack(db(), marc!.id, MARC, '30')
  await plan(lea!.id, { count: 1, firstDueOn: day('2026-08-01') })

  assert.deepEqual(await remove(lea!.id), incomes.toSorted())
  assert.deepEqual(await owedOn(ON_DINNER), [[MARC, '30.00']])
  assert.deepEqual(
    [...(await db()`select movement_id, share_id from recoveries.refund`)],
    [{ movementId: other, shareId: marc!.id }],
  )
  assert.equal((await getMovements(db(), OWNER, incomes)).length, 2)
  assert.deepEqual([...(await db()`select from recoveries.advance_share_installment`)], [])
})

test('a share nothing came back on is dropped by name too, and so is a rule', async () => {
  await share(DINNER, [owes(LEA, '30')])
  await shareCommitment(PHONE, [ofEach(LEA, '10')])
  for (const on of [ON_DINNER, { commitmentIds: [PHONE] }]) {
    assert.deepEqual(await remove((await shareOn(on, LEA)).id), [])
    assert.deepEqual(await owedOn(on), [])
  }
})

test('a share written off keeps what came back on it, and the others are left alone', async () => {
  await share(DINNER, [owes(LEA, '30'), owes(MARC, '30')])
  const [lea] = await sharesOn(db(), OWNER, ON_DINNER)
  await payBack(db(), lea!.id, LEA, '10')
  const close = () => inTransaction((tx) => closeShare(tx, OWNER, lea!.id))
  await close()
  // Written off again, or planned after that, it is still written off.
  await close()
  await plan(lea!.id, { count: 2, firstDueOn: day('2026-08-01') })
  const shares = await sharesOn(db(), OWNER, ON_DINNER)
  assert.deepEqual(
    shares.map(({ amount, refunded, closed }) => [amount, refunded, closed]),
    [
      ['30.00', '10.00', true],
      ['30.00', '0.00', false],
    ],
  )
  assert.equal(claimState(shares), 'open')
})

test('what is owed of every occurrence is a rule: it is neither written off nor planned', async () => {
  await shareCommitment(PHONE, [ofEach(LEA, '10')])
  const { id: rule } = await shareOn({ commitmentIds: [PHONE] }, LEA)
  for (const gesture of [
    () => inTransaction((tx) => closeShare(tx, OWNER, rule)),
    () => plan(rule, { count: 0, firstDueOn: TODAY }),
    () => plan(rule, null),
  ])
    await assert.rejects(gesture, refused('claim_is_a_rule'))
})

/** A share of that amount on the dinner, to plan. */
async function planned(amount: string): Promise<string> {
  await share(DINNER, [owes(LEA, amount)])
  return (await shareOn(ON_DINNER, LEA)).id
}

test('a plan of equal payments adds up to the share, the last one carrying the rounding', async () => {
  const lea = await planned('50')
  const monthly = [
    { dueOn: '2026-08-31', amount: '16.66' },
    { dueOn: '2026-09-30', amount: '16.66' },
    { dueOn: '2026-10-30', amount: '16.68' },
  ]
  assert.deepEqual(await plan(lea, { count: 3, firstDueOn: day('2026-08-31') }), monthly)
  assert.deepEqual(await planOf(lea), monthly)
  const everyOtherWeek = {
    count: 2,
    firstDueOn: day('2026-08-01'),
    periodUnit: 'week',
    periodCount: 2,
  } as const
  assert.deepEqual(await plan(lea, everyOtherWeek), [
    { dueOn: '2026-08-01', amount: '25.00' },
    { dueOn: '2026-08-15', amount: '25.00' },
  ])
  assert.equal((await planOf(lea)).length, 2)
})

test('a plan stated line by line keeps its order and adds up to the share exactly', async () => {
  const lea = await planned('60')
  const line = (dueOn: string, amount: string) => ({ dueOn: day(dueOn), amount })
  await assert.rejects(plan(lea, { lines: [] }), refused('schedule_empty'))
  await assert.rejects(
    plan(lea, { lines: [line('2026-08-01', '20'), line('2026-09-01', '39.99')] }),
    refused('schedule_sum_mismatch'),
  )
  await plan(lea, { lines: [line('2026-09-01', '40'), line('2026-08-01', '20')] })
  assert.deepEqual(await planOf(lea), [
    { dueOn: '2026-09-01', amount: '40.00' },
    { dueOn: '2026-08-01', amount: '20.00' },
  ])
})

/** A plan as a caller may send it, whatever its types say. */
const from = (firstDueOn: string, more: object = {}) =>
  ({ count: 2, firstDueOn, ...more }) as unknown as SchedulePlan
const lines = (...stated: [string, string][]) =>
  ({ lines: stated.map(([dueOn, amount]) => ({ dueOn, amount })) }) as unknown as SchedulePlan

test('a plan is refused by what is wrong with it, and the one before stays', async () => {
  const lea = await planned('60')
  const before = await plan(lea, { count: 1, firstDueOn: day('2026-08-01') })
  for (const [code, stated] of [
    ['bad_count', from('2026-08-01', { count: 0 })],
    ['bad_count', from('2026-08-01', { count: 1.5 })],
    ['bad_amount', from('2026-08-01', { count: 6001 })],
    ['bad_amount', lines(['2026-08-01', '60'], ['2026-09-01', '0'])],
    ['bad_amount', lines(['2026-08-01', '6e1'])],
    // Of two faults, the one read first is the one that always was.
    ['schedule_sum_mismatch', lines(['2026-02-31', '10'], ['2026-09-01', '0.004'])],
    ['bad_amount', from('2026-02-31', { count: 6001, periodCount: 121 })],
  ] as const)
    await assert.rejects(plan(lea, stated), refused(code), JSON.stringify(stated))
  assert.deepEqual(await planOf(lea), before)
})

test('a plan no calendar nor column can hold is refused by its reason, and the one before stays', async () => {
  const lea = await planned('60')
  const before = await plan(lea, { count: 1, firstDueOn: day('2026-08-01') })
  for (const [code, stated] of [
    ['schedule_too_long', from('2026-08-01', { count: 1601 })],
    ['bad_period', from('2026-08-01', { periodCount: 121 })],
    ['bad_period', from('2026-08-01', { periodCount: 0 })],
    ['bad_period', from('2026-08-01', { periodCount: 1.5 })],
    ['bad_period', from('2026-08-01', { periodUnit: 'day' })],
    ['bad_day', from('2026-02-31')],
    ['bad_day', from('0000-01-01')],
    ['bad_day', from('9999-12-01')],
    ['bad_day', lines(['2026-02-31', '60'])],
    ['bad_amount', lines(['2026-08-01', '60'], ['2026-09-01', '0.004'])],
  ] as const)
    await assert.rejects(plan(lea, stated), refused(code), JSON.stringify(stated))
  assert.deepEqual(await planOf(lea), before)

  await plan(lea, null)
  await share(DINNER, [owes(LEA, '16.01')])
  const cents = Array.from({ length: 1601 }, (): [string, string] => ['2026-08-01', '0.01'])
  await assert.rejects(plan(lea, lines(...cents)), refused('schedule_too_long'))
})

test('the longest plan is recorded, and one already longer is read and dropped', async () => {
  const lea = await planned('90')
  await plan(lea, { count: 1600, firstDueOn: day('2026-08-01'), periodUnit: 'week' })
  await db()`
    insert into recoveries.advance_share_installment (share_id, position, due_on, amount)
    values (${lea}, 1601, '2026-08-01', 1)
  `
  assert.equal((await planOf(lea)).length, 1601)
  assert.deepEqual(await plan(lea, null), [])
  assert.deepEqual(await planOf(lea), [])
})

test('the shares of an absorbed actor go to the one that is kept, unless both owe on the same thing', async () => {
  const merge = (from: string, to: string) => inTransaction((tx) => reassignDebtor(tx, OWNER, from, to))
  await share(DINNER, [owes(LEA, '30')])
  await shareCommitment(PHONE, [ofEach(LEA, '10')])
  await shareCommitment(SOFA, [ofTotal(MARC, '50')])
  await merge(LEA, MARC)
  assert.deepEqual(await owedOn({ ...ON_DINNER, commitmentIds: [PHONE, SOFA] }), [
    [MARC, '30.00'],
    [MARC, '10.00'],
    [MARC, '50.00'],
  ])
  // Into itself, there is nothing to move: whoever merges refuses it.
  await merge(MARC, MARC)

  await share(DINNER, [owes(MARC, '30'), owes(LEA, '10')])
  for (const [from, to] of [
    [LEA, MARC],
    [MARC, LEA],
  ] as const)
    await assert.rejects(merge(from, to), refused('merge_shares_overlap'))
  await share(DINNER, [])
  await shareCommitment(SOFA, [ofTotal(MARC, '50'), ofEach(LEA, '10')])
  await assert.rejects(merge(LEA, MARC), refused('merge_shares_overlap'))
})

test('what is missing or someone else’s is refused in the same words, and nothing is written', async () => {
  const everything = () => db()`
    select s.*, (select count(*)::int from recoveries.advance_share_installment i where i.share_id = s.id) as lines
    from recoveries.advance_share s order by id
  `
  const recorded = await everything()
  const paid = await movementOf(PHONE_PAID)
  const once = { count: 1, firstDueOn: TODAY }
  const gestures: [RefusalCode, string, (tx: Executor, named: string) => Promise<unknown>][] = [
    ['actor_not_found', THEIR_FRIEND, (tx, actor) => share(DINNER, [owes(actor, '10')], tx)],
    [
      'actor_not_found',
      THEIR_FRIEND,
      async (tx, actor) =>
        setCommitmentShares(tx, OWNER, await commitment(PHONE), [ofEach(actor, '1')], TODAY),
    ],
    ['commitment_not_found', THEIR_PHONE, (tx, commitmentId) => createShares(tx, OWNER, commitmentId, paid)],
    ['claim_not_found', THEIR_SHARE, (tx, shareId) => removeShare(tx, OWNER, shareId)],
    ['claim_not_found', THEIR_RULE, (tx, shareId) => removeShare(tx, OWNER, shareId)],
    ['claim_not_found', THEIR_SHARE, (tx, shareId) => closeShare(tx, OWNER, shareId)],
    ['claim_not_found', THEIR_SHARE, (tx, shareId) => setShareSchedule(tx, OWNER, shareId, once)],
    ['claim_not_found', THEIR_SHARE, (tx, shareId) => setShareSchedule(tx, OWNER, shareId, null)],
    ['actor_not_found', THEIR_FRIEND, (tx, actor) => reassignDebtor(tx, OWNER, actor, LEA)],
    ['actor_not_found', THEIR_FRIEND, (tx, actor) => reassignDebtor(tx, OWNER, LEA, actor)],
  ]
  // Outside a transaction: what is written before the refusal would stay.
  for (const [code, theirs, gesture] of gestures)
    for (const named of [MISSING, theirs])
      await assert.rejects(gesture(db(), named), refused(code), `${gesture} ${named}`)
  assert.deepEqual(await everything(), recorded)
})

/** What `second` does, started once `first` has written; `then` runs, and `first` commits, once it waits. */
async function meanwhile<T>(
  first: (tx: Executor) => Promise<unknown>,
  second: () => Promise<T>,
  then: (tx: Executor) => Promise<unknown> = async () => {},
): Promise<T> {
  const run: { started?: Promise<T> } = {}
  await inTransaction(async (tx) => {
    const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
    await first(tx)
    const started = second()
    run.started = started
    // Awaited below: until then, a failure of the first one is the one to report.
    let ended = false
    started.then(
      () => (ended = true),
      () => (ended = true),
    )
    for (let waits = false; !waits; ) {
      assert.ok(!ended, 'the second one did not wait for the first')
      ;[{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (select from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid))) as waits
      `
    }
    await then(tx)
  })
  if (!run.started) assert.fail('the second one never started')
  return await run.started
}

const TIMEOUT = { timeout: 20_000 }

/** Lea pays her share back, as the gesture on an income does: the share is held before the refund is written. */
const arriving = (shareId: string, amount: string) => async (tx: Executor) => {
  await holdShares(tx, OWNER, { ids: [shareId] })
  await payBack(tx, shareId, LEA, amount)
}

test('a share lowered or left out of the list while its refund arrives is refused', TIMEOUT, async () => {
  await share(DINNER, [owes(LEA, '30'), owes(MARC, '30')])
  await shareCommitment(SOFA, [ofTotal(LEA, '30')])
  for (const on of [ON_DINNER, { commitmentIds: [SOFA] }]) {
    const { id: lea } = await shareOn(on, LEA)
    const state = (shares: SharesSaid[]) =>
      on === ON_DINNER
        ? share(DINNER, shares)
        : shareCommitment(
            SOFA,
            shares.map((owed) => ({ ...owed, perOccurrence: false })),
          )
    await assert.rejects(
      meanwhile(arriving(lea, '20'), () => state([owes(LEA, '10')])),
      refused('advance_below_refunds'),
    )
    await assert.rejects(
      meanwhile(arriving(lea, '5'), () => state([])),
      refused('advance_has_refund'),
    )
    const { amount, refunded } = await shareOn(on, LEA)
    assert.deepEqual([amount, refunded], ['30.00', '25.00'])
  }
})

test(
  'a share dropped by name while its refund arrives is refused, then dropped with it',
  TIMEOUT,
  async () => {
    await share(DINNER, [owes(LEA, '30')])
    const { id: lea } = await shareOn(ON_DINNER, LEA)
    const known = await payBack(db(), lea, LEA, '10')
    await assert.rejects(
      meanwhile(arriving(lea, '20'), () => remove(lea)),
      refused('advance_has_refund'),
    )
    assert.equal((await shareOn(ON_DINNER, LEA)).refunded, '30.00')
    const incomes = await remove(lea)
    assert.equal(incomes.length, 2)
    assert.ok(incomes.includes(known))
  },
)

test('a share changes amount or gets a plan, whichever comes last sees the other', TIMEOUT, async () => {
  await share(DINNER, [owes(LEA, '30')])
  const { id: lea } = await shareOn(ON_DINNER, LEA)
  const once = { count: 1, firstDueOn: day('2026-08-01') }
  for (const amount of ['10', '40'])
    await assert.rejects(
      meanwhile(
        (tx) => setShareSchedule(tx, OWNER, lea, once),
        () => share(DINNER, [owes(LEA, amount)]),
      ),
      refused('share_has_schedule'),
    )
  assert.deepEqual(await planOf(lea), [{ dueOn: '2026-08-01', amount: '30.00' }])

  await plan(lea, null)
  const planned = await meanwhile(
    (tx) => share(DINNER, [owes(LEA, '10')], tx),
    () => plan(lea, once),
  )
  assert.deepEqual(planned, [{ dueOn: '2026-08-01', amount: '10.00' }])
})

test('a share is held after the installment its expense paid', TIMEOUT, async () => {
  await share(SOFA_PAID, [owes(MARC, '30')])
  const { id: marc } = await shareOn({ movementIds: [SOFA_PAID] }, MARC)
  await meanwhile(
    (tx) => tx`select from commitments.financing_installment where movement_id = ${SOFA_PAID} for update`,
    () => share(SOFA_PAID, [owes(MARC, '40')]),
    // Were the other one holding it already, each would wait for the other.
    (tx) => tx`select from recoveries.advance_share where id = ${marc} for update nowait`,
  )
})

test('a share is dropped once the incomes that paid it back are held', TIMEOUT, async () => {
  await share(DINNER, [owes(LEA, '30')])
  const { id: lea } = await shareOn(ON_DINNER, LEA)
  const income = await payBack(db(), lea, LEA, '10')
  const dropped = await meanwhile(
    (tx) => tx`select from ledger.movement where id = ${income} for no key update`,
    () => remove(lea),
    (tx) => tx`select from recoveries.advance_share where id = ${lea} for update nowait`,
  )
  assert.deepEqual(dropped, [income])
})

test('the shares of a merge are held by ascending id', TIMEOUT, async () => {
  const [low, high] = [id(41), id(42)]
  // The highest one comes first in the table: an update alone would take it first.
  await db()`
    insert into recoveries.advance_share (id, user_id, movement_id, commitment_id, per_occurrence, debtor_actor_id, amount)
    values (${high}, ${OWNER}, ${DINNER}, null, false, ${LEA}, 30), (${low}, ${OWNER}, null, ${PHONE}, true, ${LEA}, 10)
  `
  await meanwhile(
    (tx) => tx`select from recoveries.advance_share where id = ${low} for update`,
    () => inTransaction((tx) => reassignDebtor(tx, OWNER, LEA, MARC)),
    (tx) => tx`select from recoveries.advance_share where id = ${high} for update nowait`,
  )
})
