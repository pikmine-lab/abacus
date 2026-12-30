import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { closeShare } from '../src/services/advances.ts'
import { createActivity } from '../src/services/catalog.ts'
import {
  confirmNextOccurrence,
  createFinancing,
  createSubscription,
  financingSchedule,
} from '../src/services/commitments.ts'
import { declareInvoice } from '../src/services/invoices.ts'
import {
  type LinkFilters,
  linkedIds,
  linksOf,
  listedLinksOf,
  releaseMovement,
} from '../src/services/movementLinks.ts'
import {
  type CorrectMovementInput,
  correctMovement,
  type DeclareMovementInput,
  refundShare,
} from '../src/services/movements.ts'
import { seedUser, setupDb, shareOf, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, createCard, declareMovement, deleteMovement } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const refused = (code: string) => (e: DomainError) => e.code === code

async function fixture(as?: string) {
  const user = await seedUser(as)
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const savings = await createAccount({ userId: user, name: 'Savings', behavior: 'savings' })
  const shop = await createActor(user, { name: 'Shop' })
  const client = await createActor(user, { name: 'Client' })
  const activity = await createActivity(user, { name: 'Consulting', kind: 'business', vatRegistered: true })
  const card = await createCard(user, {
    name: 'Gold',
    accountId: account.id,
    expiryMonth: '2029-09',
    debitMode: 'deferred',
    statementDay: 25,
    statementShift: 'none',
    debitDay: 31,
    debitShift: 'previous',
  })
  const gym = await createSubscription(user, {
    label: 'Gym',
    actorId: shop.id,
    accountId: account.id,
    amount: 79,
    periodUnit: 'month',
    firstDueOn: '2026-01-05',
  })
  const invoice = await declareInvoice(user, {
    activityId: activity.id,
    actorId: client.id,
    issuedOn: '2026-03-01',
    baseAmount: 1000,
  })
  const expense = (over: Partial<DeclareMovementInput> = {}): DeclareMovementInput => ({
    happenedOn: '2026-03-10',
    amount: 120,
    sourceAccountId: account.id,
    targetActorId: shop.id,
    ...over,
  })
  const income = (over: Partial<DeclareMovementInput> = {}): DeclareMovementInput => ({
    happenedOn: '2026-03-10',
    amount: 60,
    sourceActorId: client.id,
    targetAccountId: account.id,
    ...over,
  })
  const transfer = (over: Partial<DeclareMovementInput> = {}): DeclareMovementInput => ({
    happenedOn: '2026-03-10',
    amount: 60,
    sourceAccountId: account.id,
    targetAccountId: savings.id,
    ...over,
  })
  const advance = await declareMovement(
    user,
    expense({ refundShares: [{ debtorActorId: client.id, amount: 100 }] }),
  )
  const shareId = await shareOf(advance.id)
  return {
    ...{ user, account, savings, shop, client, activity, card, gym, invoice, advance, shareId },
    ...{ expense, income, transfer },
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

/** Everything a movement may leave behind, as the database holds it. */
async function written() {
  const [movements, shares, statements] = await Promise.all([
    db()`select * from movement order by id`,
    db()`select * from advance_share order by id`,
    db()`select * from card_statement order by id`,
  ])
  return { movements: [...movements], shares: [...shares], statements: [...statements] }
}

/**
 * Each rule on its own: a movement every other rule accepts, and the link that
 * breaks this one. The database checks none of them.
 */
type Rule = [
  code: string,
  what: string,
  from: (f: Fixture) => DeclareMovementInput,
  wrong: (f: Fixture) => Partial<DeclareMovementInput>,
]
const RULES: Rule[] = [
  ['invoice_needs_income', 'an expense', (f) => f.expense(), (f) => ({ invoiceId: f.invoice.id })],
  ['invoice_needs_income', 'a transfer', (f) => f.transfer(), (f) => ({ invoiceId: f.invoice.id })],
  ['refund_is_income', 'an expense', (f) => f.expense(), (f) => ({ refundsShareId: f.shareId })],
  ['refund_is_income', 'a transfer', (f) => f.transfer(), (f) => ({ refundsMovementId: f.advance.id })],
  [
    'refund_has_no_card',
    'a share',
    (f) => f.income({ cardId: f.card.id }),
    (f) => ({ refundsShareId: f.shareId }),
  ],
  [
    'refund_has_no_card',
    'an expense',
    (f) => f.income({ cardId: f.card.id }),
    (f) => ({ refundsMovementId: f.advance.id }),
  ],
  ['reserve_is_income', 'an expense', (f) => f.expense(), (f) => ({ reservesCommitmentId: f.gym.id })],
  ['reserve_is_income', 'a transfer', (f) => f.transfer(), (f) => ({ reservesCommitmentId: f.gym.id })],
  [
    'reserve_has_no_card',
    'an income',
    (f) => f.income({ cardId: f.card.id }),
    (f) => ({ reservesCommitmentId: f.gym.id }),
  ],
  [
    'reserve_or_refund',
    'a share',
    (f) => f.income({ refundsShareId: f.shareId }),
    (f) => ({ reservesCommitmentId: f.gym.id }),
  ],
  [
    'reserve_or_refund',
    'an expense',
    (f) => f.income({ reservesCommitmentId: f.gym.id }),
    (f) => ({ refundsMovementId: f.advance.id }),
  ],
  [
    'reserve_has_no_invoice',
    'an income',
    (f) => f.income({ invoiceId: f.invoice.id }),
    (f) => ({ reservesCommitmentId: f.gym.id }),
  ],
  [
    'invoice_currency_mismatch',
    'dollars on an invoice in euros',
    (f) => f.income({ activityId: f.activity.id, currency: 'USD', eurAmount: 55 }),
    (f) => ({ invoiceId: f.invoice.id }),
  ],
  ['transfer_has_no_vat', 'even none of it', (f) => f.transfer(), () => ({ vatAmount: 0 })],
  [
    'vat_outside_amount',
    'below zero',
    (f) => f.expense({ activityId: f.activity.id }),
    () => ({ vatAmount: -0.01 }),
  ],
  [
    'vat_outside_amount',
    'above the amount',
    (f) => f.expense({ activityId: f.activity.id }),
    () => ({ vatAmount: 120.01 }),
  ],
  [
    'vat_outside_amount',
    'above it once rounded',
    (f) => f.expense({ activityId: f.activity.id, amount: 120.004 }),
    () => ({ vatAmount: 120.005 }),
  ],
  ['vat_needs_registered_activity', 'no activity', (f) => f.expense(), () => ({ vatAmount: 20 })],
]
for (const [code, what, from, wrong] of RULES)
  test(`${code}, ${what}: refused as declared and as corrected, and nothing is written`, async () => {
    const f = await fixture()
    const stored = await written()
    await assert.rejects(declareMovement(f.user, { ...from(f), ...wrong(f) }), refused(code))
    assert.deepEqual(await written(), stored)

    const movement = await declareMovement(f.user, from(f))
    const declared = await written()
    // The day moves too: the ledger has written it by the time the link is refused.
    const correction = { ...wrong(f), happenedOn: '2026-03-28', note: 'moved' } as CorrectMovementInput
    await assert.rejects(correctMovement(f.user, movement.id, correction), refused(code))
    assert.deepEqual(await written(), declared)
  })

test('an invoice in a foreign currency is paid in it, whatever the euros received, and in no other', async () => {
  const f = await fixture()
  const invoice = await declareInvoice(f.user, {
    activityId: f.activity.id,
    actorId: f.client.id,
    issuedOn: '2026-03-01',
    baseAmount: 60,
    currency: 'USD',
  })
  const paying = { invoiceId: invoice.id }
  await assert.rejects(declareMovement(f.user, f.income(paying)), refused('invoice_currency_mismatch'))
  const paid = await declareMovement(f.user, f.income({ ...paying, currency: 'USD', eurAmount: 55 }))
  assert.deepEqual([paid.invoiceId, paid.originalAmount, paid.amount], [invoice.id, '60.00', '55.00'])
  // Said to be in euros after all, it no longer pays that invoice.
  await assert.rejects(
    correctMovement(f.user, paid.id, { currency: 'EUR', amount: 55 }),
    refused('invoice_currency_mismatch'),
  )
})

const NAMED: [code: string, what: string, link: (f: Fixture) => Partial<DeclareMovementInput>][] = [
  ['claim_not_found', 'a share', (f) => ({ refundsShareId: f.shareId })],
  ['movement_not_found', 'an expense', (f) => ({ refundsMovementId: f.advance.id })],
  ['commitment_not_found', 'a commitment', (f) => ({ reservesCommitmentId: f.gym.id })],
  ['invoice_not_found', 'an invoice', (f) => ({ invoiceId: f.invoice.id })],
]
for (const [code, what, link] of NAMED)
  test(`${code}: an income is tied to ${what} of its own ledger only`, async () => {
    const f = await fixture()
    const other = await fixture('user-2')
    const income = await declareMovement(f.user, f.income())
    const stored = await written()
    await assert.rejects(declareMovement(f.user, f.income(link(other))), refused(code))
    await assert.rejects(
      correctMovement(f.user, income.id, link(other) as CorrectMovementInput),
      refused(code),
    )
    assert.deepEqual(await written(), stored)
  })

test('vat_needs_registered_activity: neither a personal activity nor one that charges no VAT states it', async () => {
  const f = await fixture()
  const personal = await createActivity(f.user, { name: 'Choir' })
  const exempt = await createActivity(f.user, { name: 'Lessons', kind: 'business' })
  for (const activityId of [personal.id, exempt.id])
    await assert.rejects(
      declareMovement(f.user, f.expense({ activityId, vatAmount: 20 })),
      refused('vat_needs_registered_activity'),
    )
  const stated = await declareMovement(f.user, f.expense({ activityId: f.activity.id, vatAmount: 20 }))
  await assert.rejects(
    correctMovement(f.user, stated.id, { activityId: exempt.id }),
    refused('vat_needs_registered_activity'),
  )
})

test('the VAT may be the whole amount or nothing, and is kept to the cent', async () => {
  const f = await fixture()
  for (const [vatAmount, kept] of [
    [120, '120.00'],
    [120.004, '120.00'],
    [0, '0.00'],
    [20.005, '20.01'],
  ] as const) {
    const movement = await declareMovement(f.user, f.expense({ activityId: f.activity.id, vatAmount }))
    assert.equal(movement.vatAmount, kept)
  }
})

test('an amount is lowered with the VAT inside it, never below the VAT it keeps', async () => {
  const f = await fixture()
  const movement = await declareMovement(f.user, f.expense({ activityId: f.activity.id, vatAmount: 20 }))
  await assert.rejects(correctMovement(f.user, movement.id, { amount: 19.99 }), refused('vat_outside_amount'))
  const lowered = await correctMovement(f.user, movement.id, { amount: 12, vatAmount: 2 })
  assert.deepEqual([lowered.amount, lowered.vatAmount], ['12.00', '2.00'])
  // Raised together too, in the order that would have refused the VAT first.
  const raised = await correctMovement(f.user, movement.id, { amount: 240, vatAmount: 40 })
  assert.deepEqual([raised.amount, raised.vatAmount], ['240.00', '40.00'])
  assert.equal((await correctMovement(f.user, movement.id, { vatAmount: null })).vatAmount, null)
})

test('an expense that becomes a transfer drops the VAT it had, and refuses one it is given', async () => {
  const f = await fixture()
  const movement = await declareMovement(f.user, f.expense({ activityId: f.activity.id, vatAmount: 20 }))
  const toTransfer = { targetActorId: null, targetAccountId: f.savings.id }
  await assert.rejects(
    correctMovement(f.user, movement.id, { ...toTransfer, vatAmount: 20 }),
    refused('transfer_has_no_vat'),
  )
  const moved = await correctMovement(f.user, movement.id, toTransfer)
  assert.deepEqual([moved.kind, moved.vatAmount], ['transfer', null])
})

const LINKS: [string, string, (f: Fixture) => Partial<DeclareMovementInput>, CorrectMovementInput][] = [
  ['refund_is_income', 'a refund', (f) => ({ refundsShareId: f.shareId }), { refundsShareId: null }],
  [
    'reserve_is_income',
    'money received for a commitment',
    (f) => ({ reservesCommitmentId: f.gym.id }),
    { reservesCommitmentId: null },
  ],
  [
    'invoice_needs_income',
    'the payment of an invoice',
    (f) => ({ invoiceId: f.invoice.id }),
    { invoiceId: null },
  ],
]
for (const [code, what, link, unlink] of LINKS)
  test(`${code}: ${what} becomes an expense only once its link is taken away`, async () => {
    const f = await fixture()
    const { id } = await declareMovement(f.user, f.income(link(f)))
    const toExpense = {
      sourceActorId: null,
      sourceAccountId: f.account.id,
      targetAccountId: null,
      targetActorId: f.shop.id,
    }
    const stored = await written()
    await assert.rejects(correctMovement(f.user, id, toExpense), refused(code))
    assert.deepEqual(await written(), stored)

    const expense = await correctMovement(f.user, id, { ...toExpense, ...unlink })
    assert.equal(expense.kind, 'expense')
    assert.deepEqual(
      [expense.refundsShareId, expense.reservesCommitmentId, expense.invoiceId],
      [null, null, null],
    )
  })

test('an expense takes the incomes that already paid it back, and is refunded on the spot', async () => {
  const f = await fixture()
  const before = await declareMovement(f.user, f.income({ amount: 30 }))
  const expense = await declareMovement(f.user, f.expense({ refundedBy: [before.id] }))
  const taken = (await linksOf(db(), f.user, [before.id])).get(before.id)
  assert.equal(taken?.refundsShareId, await shareOf(expense.id))

  await assert.rejects(declareMovement(f.user, f.expense({ refundedNow: true })), refused('not_an_advance'))
  const advance = await declareMovement(
    f.user,
    f.expense({ refundShares: [{ debtorActorId: f.shop.id, amount: 45 }], refundedNow: true }),
  )
  const [refund] = await db()`
    select amount, target_account_id from movement where refunds_share_id = ${await shareOf(advance.id)}
  `
  assert.deepEqual({ ...refund }, { amount: '45.00', targetAccountId: f.account.id })
})

test('a deleted movement frees its installment, its operation and its shares', async () => {
  const f = await fixture()
  const sofa = await createFinancing(f.user, {
    label: 'Sofa',
    actorId: f.shop.id,
    accountId: f.account.id,
    totalAmount: 900,
    installmentsTotal: 3,
    firstDueOn: '2026-01-26',
  })
  const { movement } = await confirmNextOccurrence(f.user, sofa.id)
  await correctMovement(f.user, movement.id, { refundShares: [{ debtorActorId: f.client.id, amount: 50 }] })
  const broker = await createAccount({ userId: f.user, name: 'Broker', behavior: 'investment' })
  const [operation] = await db()<[{ id: string }]>`
    insert into investment_operation (user_id, account_id, type, amount, operated_on, movement_id)
    values (${f.user}, ${broker.id}, 'fee', 5, '2026-01-26', ${movement.id}) returning id
  `

  const nextDue = async () => {
    const [plan] = await db()<
      [{ nextDueOn: string }]
    >`select next_due_on from commitment where id = ${sofa.id}`
    return plan.nextDueOn
  }
  assert.equal(await nextDue(), '2026-02-26')

  // Before the row goes: the foreign keys would do part of it, and hide that it was not done.
  await db().begin((tx) => releaseMovement(tx, f.user, movement.id))
  assert.equal((await financingSchedule(f.user, sofa.id))[0]?.movementId, null)
  const [freed] = await db()`select movement_id from investment_operation where id = ${operation.id}`
  assert.deepEqual({ ...freed }, { movementId: null })
  assert.equal((await db()`select from advance_share where movement_id = ${movement.id}`).length, 0)
  assert.equal(await nextDue(), '2026-01-26')

  await deleteMovement(f.user, movement.id)
  // The plan is back on the installment that is owed again.
  const again = await confirmNextOccurrence(f.user, sofa.id)
  assert.equal(again.movement.happenedOn, '2026-01-26')
})

test('refunded_movement: an advance keeps its refund, its shares and its row', async () => {
  const f = await fixture()
  await declareMovement(f.user, f.income({ refundsShareId: f.shareId }))
  const stored = await written()
  await assert.rejects(deleteMovement(f.user, f.advance.id), refused('refunded_movement'))
  assert.deepEqual(await written(), stored)
})

test('the links of a movement are read by its owner only', async () => {
  const f = await fixture()
  const stranger = await seedUser('user-2')
  const paid = await declareMovement(f.user, f.income({ invoiceId: f.invoice.id, vatAmount: 10 }))
  const asked = [paid.id, f.advance.id, '00000000-0000-0000-0000-000000000000']
  const links = await linksOf(db(), f.user, asked)
  assert.deepEqual([...links.keys()].sort(), [paid.id, f.advance.id].sort())
  const none = {
    ...{ activityId: null, vatAmount: null, invoiceId: null, commitmentId: null },
    ...{ levyId: null, levyEntry: null, levyPeriodStart: null, levyInstalment: null },
    ...{ reservesCommitmentId: null, refundsShareId: null },
  }
  assert.deepEqual(links.get(f.advance.id), none)
  assert.deepEqual(links.get(paid.id), {
    ...none,
    activityId: f.activity.id,
    vatAmount: '10.00',
    invoiceId: f.invoice.id,
  })
  assert.equal((await linksOf(db(), stranger, asked)).size, 0)
  assert.equal((await linksOf(db(), f.user, [])).size, 0)
})

/** A ledger with one movement for each thing a link filter tells apart. */
async function linked(as?: string) {
  const f = await fixture(as)
  const owes = (amount: number) => ({ refundShares: [{ debtorActorId: f.client.id, amount }] })
  const back = await declareMovement(f.user, f.expense(owes(10)))
  const backShare = await shareOf(back.id)
  const stopped = await declareMovement(f.user, f.expense(owes(20)))
  await closeShare(f.user, await shareOf(stopped.id))
  const { movement: occurrence } = await confirmNextOccurrence(f.user, f.gym.id)
  const movements = {
    open: f.advance,
    back,
    stopped,
    occurrence,
    refund: await refundShare(f.user, backShare, { on: '2026-03-12' }),
    forGym: await declareMovement(f.user, f.income({ reservesCommitmentId: f.gym.id })),
    paid: await declareMovement(f.user, f.income({ activityId: f.activity.id, invoiceId: f.invoice.id })),
    hosting: await declareMovement(f.user, f.expense({ activityId: f.activity.id })),
    saved: await declareMovement(f.user, f.transfer()),
  }
  const nameOf = new Map(Object.entries(movements).map(([name, { id }]) => [id, name]))
  const named = (ids?: string[]) => ids?.map((id) => nameOf.get(id)).sort()
  return { ...f, backShare, movements, named }
}
type Linked = Awaited<ReturnType<typeof linked>>

const SELECTIONS: [string, (l: Linked) => LinkFilters, { among?: string[]; except?: string[] }][] = [
  ['an activity', (l) => ({ activityId: l.activity.id }), { among: ['hosting', 'paid'] }],
  ['no activity leaves out those with one', () => ({ activityId: null }), { except: ['hosting', 'paid'] }],
  // Money received for the commitment is no occurrence of it.
  ['a commitment', (l) => ({ commitmentId: l.gym.id }), { among: ['occurrence'] }],
  ['the open advances', () => ({ advances: 'open' }), { among: ['open'] }],
  ['the settled ones', () => ({ advances: 'settled' }), { among: ['back'] }],
  ['those written off', () => ({ advances: 'written_off' }), { among: ['stopped'] }],
  ['the refunds', () => ({ advances: 'refunds' }), { among: ['refund'] }],
  ['the refunds of a share', (l) => ({ refundsShareIds: [l.backShare] }), { among: ['refund'] }],
  ['the refunds of no share', () => ({ refundsShareIds: [] }), { among: [] }],
  ['what is left to categorise', () => ({ uncategorised: true }), { except: ['forGym', 'refund'] }],
  [
    'what says nothing yet of what it is',
    () => ({ unlinked: true }),
    { except: ['forGym', 'paid', 'refund'] },
  ],
  [
    'two filters that leave out, each its own',
    () => ({ activityId: null, uncategorised: true }),
    { except: ['forGym', 'hosting', 'paid', 'refund'] },
  ],
  [
    'one that keeps and one that leaves out',
    (l) => ({ activityId: l.activity.id, unlinked: true }),
    { among: ['hosting'] },
  ],
  ['two that keep', (l) => ({ activityId: l.activity.id, advances: 'open' }), { among: [] }],
]
test('a filter on a link gives the movements it keeps, or those it leaves out', async () => {
  const l = await linked()
  await linked('user-2')
  for (const [what, filters, expected] of SELECTIONS) {
    const ids = await linkedIds(db(), l.user, filters(l))
    assert.deepEqual(
      Object.fromEntries(Object.entries(ids ?? {}).map(([side, list]) => [side, l.named(list)])),
      expected,
      what,
    )
  }
  for (const none of [{}, { uncategorised: false, unlinked: false }])
    assert.equal(await linkedIds(db(), l.user, none), null)
})

test('a filter on what someone else owns keeps nothing', async () => {
  const l = await linked()
  const stranger = await seedUser('user-2')
  for (const filters of [
    { activityId: l.activity.id },
    { commitmentId: l.gym.id },
    { refundsShareIds: [l.backShare] },
    { advances: 'open' as const },
  ])
    assert.deepEqual(await linkedIds(db(), stranger, filters), { among: [] })
  assert.deepEqual(await linkedIds(db(), stranger, { activityId: null }), { except: [] })
})

test('a listed movement says what came back of it, what it drew, and what it pays back', async () => {
  const l = await linked()
  const all = Object.values(l.movements).map(({ id }) => id)
  const listed = await listedLinksOf(db(), l.user, all)
  assert.equal(listed.size, all.length)
  const said = (movement: { id: string }) => {
    const { refunded, lastRefundedOn, drawn, refundsMovementId, refundsCommitmentId, shares } =
      listed.get(movement.id) ?? assert.fail('not listed')
    return {
      ...{ refunded, lastRefundedOn, drawn, refundsMovementId, refundsCommitmentId },
      shares: shares.map((s) => [s.amount, s.refunded, s.closed]),
    }
  }
  const nothing = {
    ...{ refunded: null, lastRefundedOn: null, drawn: null },
    ...{ refundsMovementId: null, refundsCommitmentId: null, shares: [] },
  }
  const { open, back, stopped, occurrence, refund, forGym, paid } = l.movements
  assert.deepEqual(said(open), { ...nothing, refunded: '0.00', shares: [['100.00', '0.00', false]] })
  assert.deepEqual(said(back), {
    ...nothing,
    refunded: '10.00',
    lastRefundedOn: '2026-03-12',
    shares: [['10.00', '10.00', false]],
  })
  assert.deepEqual(said(stopped), { ...nothing, refunded: '0.00', shares: [['20.00', '0.00', true]] })
  assert.deepEqual(said(refund), { ...nothing, refundsMovementId: back.id })
  assert.deepEqual(said(forGym), nothing)
  assert.deepEqual(said(occurrence), nothing)
  assert.equal(listed.get(paid.id)?.invoiceId, l.invoice.id)

  const stranger = await seedUser('user-2')
  assert.equal((await listedLinksOf(db(), stranger, all)).size, 0)
  assert.equal((await listedLinksOf(db(), l.user, [])).size, 0)
})

test('an occurrence draws from what was received for its commitment, a refund of the total names it', async () => {
  const f = await fixture()
  await declareMovement(f.user, f.income({ happenedOn: '2026-01-02', reservesCommitmentId: f.gym.id }))
  const { movement: occurrence } = await confirmNextOccurrence(f.user, f.gym.id)
  const sofa = await createFinancing(f.user, {
    label: 'Sofa',
    actorId: f.shop.id,
    accountId: f.account.id,
    totalAmount: 900,
    installmentsTotal: 3,
    firstDueOn: '2026-01-26',
    refundShares: [{ debtorActorId: f.client.id, amount: 300, perOccurrence: false }],
  })
  const [claim] = await db()<[{ id: string }]>`select id from advance_share where commitment_id = ${sofa.id}`
  const refund = await declareMovement(f.user, f.income({ refundsShareId: claim.id }))
  const listed = await listedLinksOf(db(), f.user, [occurrence.id, refund.id])
  assert.equal(listed.get(occurrence.id)?.drawn, '60.00')
  assert.equal(listed.get(refund.id)?.refundsCommitmentId, sofa.id)
  assert.equal(listed.get(refund.id)?.refundsMovementId, null)
})
