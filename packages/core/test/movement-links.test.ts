import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { createActivity } from '../src/services/catalog.ts'
import { declareInvoice } from '../src/services/invoices.ts'
import { type LinkFilters, linkedIds, otherLinksOf } from '../src/services/movementLinks.ts'
import { confirmOccurrence, createSubscription } from './commitments.ts'
import { seedUser, setupDb, shareOf, teardownDb, truncateAll } from './helpers.ts'
import {
  closeShare,
  correctMovement,
  createAccount,
  createActor,
  declareMovement,
  type MovementCorrection,
  type NewMovement,
  refundShare,
} from './ledger.ts'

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
  const expense = (over: Partial<NewMovement> = {}): NewMovement => ({
    happenedOn: '2026-03-10',
    amount: 120,
    sourceAccountId: account.id,
    targetActorId: shop.id,
    ...over,
  })
  const income = (over: Partial<NewMovement> = {}): NewMovement => ({
    happenedOn: '2026-03-10',
    amount: 60,
    sourceActorId: client.id,
    targetAccountId: account.id,
    ...over,
  })
  const transfer = (over: Partial<NewMovement> = {}): NewMovement => ({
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
  return {
    ...{ user, account, savings, shop, client, activity, gym, invoice, advance },
    ...{ expense, income, transfer },
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

/** Every movement, as the database holds it. */
async function written() {
  return [...(await db()`select * from movement order by id`)]
}

/**
 * Each rule on its own: a movement every other rule accepts, and the link that
 * breaks this one. The database checks none of them.
 */
type Rule = [
  code: string,
  what: string,
  from: (f: Fixture) => NewMovement,
  wrong: (f: Fixture) => Partial<NewMovement>,
]
const RULES: Rule[] = [
  ['invoice_needs_income', 'an expense', (f) => f.expense(), (f) => ({ invoiceId: f.invoice.id })],
  ['invoice_needs_income', 'a transfer', (f) => f.transfer(), (f) => ({ invoiceId: f.invoice.id })],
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
    const correction = { ...wrong(f), happenedOn: '2026-03-28', note: 'moved' } as MovementCorrection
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

test('an income pays an invoice of its own person only', async () => {
  const f = await fixture()
  const other = await fixture('user-2')
  const income = await declareMovement(f.user, f.income())
  const stored = await written()
  const theirs = { invoiceId: other.invoice.id }
  await assert.rejects(declareMovement(f.user, f.income(theirs)), refused('invoice_not_found'))
  await assert.rejects(correctMovement(f.user, income.id, theirs), refused('invoice_not_found'))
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

test('the payment of an invoice becomes an expense only once its link is taken away', async () => {
  const f = await fixture()
  const { id } = await declareMovement(f.user, f.income({ invoiceId: f.invoice.id }))
  const toExpense = {
    sourceActorId: null,
    sourceAccountId: f.account.id,
    targetAccountId: null,
    targetActorId: f.shop.id,
  }
  const stored = await written()
  await assert.rejects(correctMovement(f.user, id, toExpense), refused('invoice_needs_income'))
  assert.deepEqual(await written(), stored)

  const expense = await correctMovement(f.user, id, { ...toExpense, invoiceId: null })
  assert.deepEqual([expense.kind, expense.invoiceId], ['expense', null])
})

test('the links of a movement are read by its owner only', async () => {
  const f = await fixture()
  const stranger = await seedUser('user-2')
  const paid = await declareMovement(f.user, f.income({ invoiceId: f.invoice.id, vatAmount: 10 }))
  const asked = [paid.id, f.advance.id, '00000000-0000-0000-0000-000000000000']
  const links = await otherLinksOf(db(), f.user, asked)
  assert.deepEqual([...links.keys()].sort(), [paid.id, f.advance.id].sort())
  const none = {
    ...{ activityId: null, vatAmount: null, invoiceId: null, commitmentId: null },
    ...{ levyId: null, levyEntry: null, levyPeriodStart: null, levyInstalment: null },
  }
  assert.deepEqual(links.get(f.advance.id), none)
  assert.deepEqual(links.get(paid.id), {
    ...none,
    activityId: f.activity.id,
    vatAmount: '10.00',
    invoiceId: f.invoice.id,
  })
  assert.equal((await otherLinksOf(db(), stranger, asked)).size, 0)
  assert.equal((await otherLinksOf(db(), f.user, [])).size, 0)
})

/** A ledger with one movement for each thing a link filter tells apart. */
async function linked(as?: string) {
  const f = await fixture(as)
  const owes = (amount: number) => ({ refundShares: [{ debtorActorId: f.client.id, amount }] })
  const back = await declareMovement(f.user, f.expense(owes(10)))
  const backShare = await shareOf(back.id)
  const stopped = await declareMovement(f.user, f.expense(owes(20)))
  await closeShare(f.user, stopped.id)
  const occurrence = await confirmOccurrence(f.user, f.gym.id)
  const movements = {
    open: f.advance,
    back,
    stopped,
    occurrence,
    refund: await refundShare(f.user, back.id, '2026-03-12'),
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
