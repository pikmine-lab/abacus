import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { closeActivity, createActivity, setActivityAccounts } from '@abacus/core/services/catalog'
import { declareInvoice } from '@abacus/core/services/invoices'
import { flowTotals } from '@abacus/core/services/reports'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  accounts,
  type Context,
  cardStatements,
  contextFor,
  correctMovement,
  createAccount,
  createActor,
  createCard,
  createCategory,
  createSubscription,
  dailyBalance,
  declareMovement,
  listActors,
  movements,
  Refusal,
  type RefusalCode,
  recordBalanceCheck,
  setTimeZone,
  validateStatement,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let stranger: Context
let userId: string

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
  userId = person.userId
})
afterEach(() => mock.timers.reset())
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const accountOf = (name: string, behavior: 'payment' | 'savings' = 'payment') =>
  createAccount(person, { name, behavior })

/** Declares, and gives the movement alone. */
const declared = async (input: Parameters<typeof declareMovement>[1]) =>
  (await declareMovement(person, input)).movement

/** Who the person knows, by name. */
const known = async () => (await listActors(person, {})).actors.map(({ name }) => name).sort()

/** An account opened on 1000 euros, its card cut off on the 25th and debited on the last working day. */
async function deferredCard() {
  const checking = await createAccount(person, {
    name: 'Checking',
    behavior: 'payment',
    openingBalance: '1000',
    openedOn: '2026-01-01',
  })
  const card = await createCard(person, {
    name: 'Gold',
    accountId: checking.id,
    expiryMonth: '2029-09',
    debitMode: 'deferred',
    statementDay: 25,
    statementShift: 'none',
    debitDay: 31,
    debitShift: 'previous',
  })
  const shop = await createActor(person, { name: 'Shop' })
  return { checking, card, shop }
}

test('a movement is given back whole, with the actors it created', async () => {
  const checking = await accountOf('Checking')
  const { movement, createdActors } = await declareMovement(person, {
    happenedOn: '2026-02-01',
    amount: '12.345',
    sourceAccountId: checking.id,
    targetActor: { name: ' Bakery ', create: true },
    accrualMonth: '2026-01',
    note: 'bread',
  })
  const [bakery] = (await listActors(person, {})).actors
  assert.deepEqual(movement, {
    id: movement.id,
    kind: 'expense',
    happenedOn: '2026-02-01',
    purchasedOn: null,
    awaitingDebit: false,
    amount: { amount: '12.35', currency: 'EUR' },
    original: null,
    vat: null,
    sourceAccountId: checking.id,
    sourceActorId: null,
    targetAccountId: null,
    targetActorId: bakery?.id,
    categoryId: null,
    cardId: null,
    note: 'bread',
    accrualMonth: '2026-01',
    ghost: false,
    activityId: null,
    invoiceId: null,
    commitmentId: null,
    reservesCommitmentId: null,
    refundsShareId: null,
    balanceCheckId: null,
  })
  assert.deepEqual(createdActors, [{ id: bakery?.id, name: 'Bakery' }])
})

test('only a name nobody answers to creates an actor, once however often it is said', async () => {
  const checking = await accountOf('Checking')
  const shop = await createActor(person, { name: 'Shop' })
  const { movement, createdActors } = await declareMovement(person, {
    happenedOn: '2026-02-01',
    amount: '90',
    sourceAccountId: checking.id,
    targetActor: { name: 'SHOP', create: true },
    refundShares: [
      { debtor: { name: 'Alex', create: true }, amount: '30' },
      { debtor: { name: 'Sam', create: true }, amount: '30' },
    ],
  })
  assert.equal(movement.targetActorId, shop.id)
  assert.deepEqual(
    createdActors.map(({ name }) => name),
    ['Alex', 'Sam'],
  )

  const again = await declareMovement(person, {
    happenedOn: '2026-02-02',
    amount: '90',
    sourceAccountId: checking.id,
    targetActor: { name: 'Kim', create: true },
    refundShares: [{ debtor: { name: 'kim', create: true }, amount: '30' }],
  })
  assert.deepEqual(
    again.createdActors.map(({ id, name }) => ({ id, name })),
    [{ id: again.movement.targetActorId, name: 'Kim' }],
  )
  assert.deepEqual(await known(), ['Alex', 'Kim', 'Sam', 'Shop'])
})

test('a refused declaration leaves no movement, and none of the actors it had created', async () => {
  const checking = await accountOf('Checking')
  const expense = { happenedOn: '2026-02-01', amount: '30', sourceAccountId: checking.id }
  const shop = { name: 'Shop', create: true }
  const refused = (input: Partial<Parameters<typeof declareMovement>[1]>, code: RefusalCode) =>
    assert.rejects(declareMovement(person, { ...expense, targetActor: shop, ...input }), refusal(code), code)

  // By the ledger, once the counterparty exists.
  await refused({ categoryId: checking.id }, 'category_not_found')
  // By packages/core, once the debtors exist too.
  await refused(
    { refundShares: [{ debtor: { name: 'Alex', create: true }, amount: '31' }] },
    'advance_amount_too_large',
  )
  // By the second name, once the first exists.
  await refused(
    { refundShares: [{ debtor: { name: 'Alex', create: false }, amount: '10' }] },
    'actor_unknown',
  )

  assert.deepEqual(await known(), [])
  assert.deepEqual((await movements(person, {})).movements, [])
})

test('a refused link leaves no statement on the card either', async () => {
  const { checking, card, shop } = await deferredCard()
  await assert.rejects(
    declared({
      happenedOn: '2026-03-10',
      amount: '120',
      sourceAccountId: checking.id,
      targetActor: { id: shop.id },
      cardId: card.id,
      vatAmount: '20',
    }),
    refusal('vat_needs_registered_activity'),
  )
  assert.deepEqual((await cardStatements(person, { cardId: card.id })).statements, [])
})

test('what cannot be read is refused by its own code, and nothing is written', async () => {
  const checking = await accountOf('Checking')
  const expense = {
    happenedOn: '2026-02-01',
    amount: '30',
    sourceAccountId: checking.id,
    targetActor: { name: 'Shop', create: true },
  }
  const unreadable: [Partial<Parameters<typeof declareMovement>[1]>, RefusalCode][] = [
    [{ happenedOn: '2026-02-31' }, 'bad_day'],
    [{ sourceAccountId: 'checking' }, 'invalid_input'],
    [{ targetActor: { name: ' ', create: true } }, 'invalid_input'],
    [{ amount: 'a lot' }, 'bad_amount'],
    [{ amount: '0' }, 'bad_amount'],
    [{ amount: '-3' }, 'bad_amount'],
    [{ amount: '12345678901' }, 'bad_amount'],
    // Read, then nothing is left of them once rounded, or too much.
    [{ amount: '0.001' }, 'bad_amount'],
    [{ amount: '9999999999.999' }, 'bad_amount'],
    [{ currency: 'DOLLARS' }, 'bad_currency'],
    [{ vatAmount: 'some' }, 'vat_outside_amount'],
    [{ accrualMonth: '2026-13' }, 'bad_month'],
  ]
  for (const [input, code] of unreadable)
    await assert.rejects(
      declareMovement(person, { ...expense, ...input }),
      refusal(code),
      JSON.stringify(input),
    )
  assert.deepEqual(await known(), [])
  assert.deepEqual((await movements(person, {})).movements, [])
})

test('nothing of someone else can be named', async () => {
  const checking = await accountOf('Checking')
  const theirs = await createActor(stranger, { name: 'Theirs' })
  const expense = { happenedOn: '2026-02-01', amount: '30', sourceAccountId: checking.id }

  await assert.rejects(
    declareMovement(person, { ...expense, targetActor: { id: theirs.id } }),
    refusal('actor_not_found'),
  )
  await assert.rejects(
    declareMovement(stranger, { ...expense, targetActor: { id: theirs.id } }),
    refusal('account_not_found'),
  )
  // The same name is someone else for each of them.
  const { createdActors } = await declareMovement(person, {
    ...expense,
    targetActor: { name: 'Theirs', create: true },
  })
  assert.equal(createdActors.length, 1)
  assert.notEqual(createdActors[0]?.id, theirs.id)
})

/** What a person has that a movement can name. */
async function belongings(owner: Context) {
  const activity = await createActivity(owner.userId, { name: 'Consulting', kind: 'business' })
  const account = await createAccount(owner, { name: 'Checking', behavior: 'payment' })
  const [shop, client] = [
    await createActor(owner, { name: 'Shop' }),
    await createActor(owner, { name: 'Client' }),
  ]
  const card = await createCard(owner, {
    name: 'Blue',
    accountId: account.id,
    expiryMonth: '2029-09',
    debitMode: 'immediate',
  })
  const category = await createCategory(owner, { name: 'Food' })
  const invoice = await declareInvoice(owner.userId, {
    activityId: activity.id,
    actorId: client.id,
    issuedOn: '2026-01-15',
    baseAmount: 1000,
  })
  const { commitment } = await createSubscription(owner, {
    label: 'Gym',
    actor: { id: shop.id },
    accountId: account.id,
    amount: '30',
    periodUnit: 'month',
    firstDueOn: '2026-03-01',
  })
  const bought = { happenedOn: '2026-02-01', amount: '30', sourceAccountId: account.id }
  const received = { happenedOn: '2026-02-02', amount: '10', targetAccountId: account.id }
  const expense = { ...bought, targetActor: { id: shop.id } }
  const income = { ...received, sourceActor: { id: client.id } }
  const { movement: advance } = await declareMovement(owner, {
    ...expense,
    refundShares: [{ debtor: { id: client.id }, amount: '10' }],
  })
  const { movement: refund } = await declareMovement(owner, income)
  const [share] = await db()<[{ id: string }]>`
    select id from advance_share where movement_id = ${advance.id}
  `
  return {
    activity,
    account,
    shop,
    client,
    card,
    category,
    invoice,
    commitment,
    expense,
    income,
    advance,
    refund,
    share,
  }
}

/** Everything the two of them recorded that a movement may change. */
async function written() {
  const tables = await Promise.all([
    db()`select * from ledger.movement order by id`,
    db()`select * from ledger.actor order by id`,
    db()`select * from advance_share order by id`,
  ])
  return tables.map((rows) => [...rows])
}

test('whatever a movement names of someone else is refused as what does not exist, and nothing is written', async () => {
  const [mine, theirs] = [await belongings(person), await belongings(stranger)]
  type Named = [from: 'expense' | 'income', naming: object, code: RefusalCode]
  const named: Named[] = [
    ['expense', { sourceAccountId: theirs.account.id }, 'account_not_found'],
    ['expense', { targetActor: { id: theirs.shop.id } }, 'actor_not_found'],
    ['expense', { categoryId: theirs.category.id }, 'category_not_found'],
    ['expense', { cardId: theirs.card.id }, 'card_not_found'],
    ['expense', { activityId: theirs.activity.id }, 'activity_not_found'],
    ['expense', { refundedBy: [theirs.refund.id] }, 'movement_not_found'],
    ['expense', { refundShares: [{ debtor: { id: theirs.client.id }, amount: '5' }] }, 'actor_not_found'],
    ['income', { targetAccountId: theirs.account.id }, 'account_not_found'],
    ['income', { sourceActor: { id: theirs.client.id } }, 'actor_not_found'],
    ['income', { invoiceId: theirs.invoice.id }, 'invoice_not_found'],
    ['income', { reservesCommitmentId: theirs.commitment.id }, 'commitment_not_found'],
    ['income', { refundsShareId: theirs.share.id }, 'claim_not_found'],
    ['income', { refundsMovementId: theirs.advance.id }, 'movement_not_found'],
  ]
  const stored = await written()
  for (const [from, naming, code] of named) {
    const id = from === 'expense' ? mine.advance.id : mine.refund.id
    const said = JSON.stringify(naming)
    await assert.rejects(declareMovement(person, { ...mine[from], ...naming }), refusal(code), said)
    await assert.rejects(correctMovement(person, { id, ...naming }), refusal(code), said)
  }
  assert.deepEqual(await written(), stored)
})

test('an expense takes the incomes that already paid it back, creating the shares they pay', async () => {
  const checking = await accountOf('Checking')
  const [lea, marc] = [
    await createActor(person, { name: 'Lea' }),
    await createActor(person, { name: 'Marc' }),
  ]
  const from = (id: string, amount: string) =>
    declared({ happenedOn: '2026-10-02', amount, sourceActor: { id }, targetAccountId: checking.id })
  const incomes = [await from(lea.id, '30'), await from(marc.id, '20')]
  const dinner = await declared({
    happenedOn: '2026-10-05',
    amount: '90',
    sourceAccountId: checking.id,
    targetActor: { name: 'Restaurant', create: true },
    refundShares: [{ debtor: { id: lea.id }, amount: '30' }],
    refundedBy: incomes.map(({ id }) => id),
  })
  const [row, ...others] = (await movements(person, { advances: 'settled' })).movements
  assert.deepEqual([row?.id, others], [dinner.id, []])
  assert.deepEqual(
    row?.shares.map(({ debtorActorId, amount, refunded }) => [debtorActorId, amount.amount, refunded.amount]),
    [
      [lea.id, '30.00', '30.00'],
      [marc.id, '20.00', '20.00'],
    ],
  )
  const refunds = (await movements(person, { advances: 'refunds' })).movements
  assert.deepEqual(
    refunds.map(({ refundsMovementId }) => refundsMovementId),
    [dinner.id, dinner.id],
  )
})

test('an advance refunded on the spot writes what each person paid back too, on the day and the account that paid', async () => {
  const { checking, card } = await deferredCard()
  const [lea, marc] = [
    await createActor(person, { name: 'Lea' }),
    await createActor(person, { name: 'Marc' }),
  ]
  const dinner = {
    happenedOn: '2026-02-10',
    amount: '50',
    sourceAccountId: checking.id,
    targetActor: { name: 'Restaurant', create: true },
    cardId: card.id,
    refundedNow: true,
  }
  await assert.rejects(declareMovement(person, dinner), refusal('not_an_advance'))
  await assert.rejects(declareMovement(person, { ...dinner, refundShares: [] }), refusal('not_an_advance'))
  assert.deepEqual((await movements(person, {})).movements, [])

  const advance = await declared({
    ...dinner,
    refundShares: [
      { debtor: { id: lea.id }, amount: '25' },
      { debtor: { id: marc.id }, amount: '10' },
    ],
  })
  const [row] = (await movements(person, { ids: [advance.id] })).movements
  assert.deepEqual([row?.claimState, row?.refunded?.amount], ['settled', '35.00'])
  const refunds = (await movements(person, { advances: 'refunds' })).movements
  assert.deepEqual(
    refunds
      .map(({ happenedOn, amount, sourceActorId, targetAccountId, cardId, refundsMovementId }) => [
        ...[happenedOn, amount.amount, sourceActorId, targetAccountId, cardId, refundsMovementId],
      ])
      .toSorted(([, a], [, b]) => (String(a) < String(b) ? -1 : 1)),
    [
      // The day of the purchase, and not that of its debit at the end of the month.
      ['2026-02-10', '10.00', marc.id, checking.id, null, advance.id],
      ['2026-02-10', '25.00', lea.id, checking.id, null, advance.id],
    ],
  )
})

test('what is left to pay back on the spot is what the incomes declared before did not', async () => {
  const checking = await accountOf('Checking')
  const lea = await createActor(person, { name: 'Lea' })
  const early = await declared({
    happenedOn: '2026-02-08',
    amount: '10',
    sourceActor: { id: lea.id },
    targetAccountId: checking.id,
  })
  const dinner = await declared({
    happenedOn: '2026-02-10',
    amount: '50',
    sourceAccountId: checking.id,
    targetActor: { name: 'Restaurant', create: true },
    refundShares: [{ debtor: { id: lea.id }, amount: '25' }],
    refundedBy: [early.id],
    refundedNow: true,
  })
  const refunds = (await movements(person, { advances: 'refunds' })).movements
  assert.deepEqual(
    refunds
      .map(({ happenedOn, amount, refundsMovementId }) => [happenedOn, amount.amount, refundsMovementId])
      .toSorted(),
    [
      ['2026-02-08', '10.00', dinner.id],
      ['2026-02-10', '15.00', dinner.id],
    ],
  )
})

test('an income named with a share and an expense pays back the share', async () => {
  const checking = await accountOf('Checking')
  const lea = await createActor(person, { name: 'Lea' })
  const spent = () =>
    declared({
      happenedOn: '2026-02-10',
      amount: '50',
      sourceAccountId: checking.id,
      targetActor: { name: 'Restaurant', create: true },
      refundShares: [{ debtor: { id: lea.id }, amount: '25' }],
    })
  const [dinner, lunch] = [await spent(), await spent()]
  const [owed] = (await movements(person, { ids: [dinner.id] })).movements
  const income = await declared({
    happenedOn: '2026-02-12',
    amount: '25',
    sourceActor: { id: lea.id },
    targetAccountId: checking.id,
    refundsShareId: owed?.shares[0]?.id,
    refundsMovementId: lunch.id,
  })
  assert.equal(income.refundsShareId, owed?.shares[0]?.id)
})

test('an income that pays an invoice feeds no reserve, whichever of the two is said last', async () => {
  const checking = await accountOf('Checking')
  const activity = await createActivity(userId, { name: 'Freelance', kind: 'business' })
  const client = await createActor(person, { name: 'ACME' })
  const invoice = await declareInvoice(userId, {
    activityId: activity.id,
    actorId: client.id,
    issuedOn: '2026-02-01',
    baseAmount: 100,
  })
  const { commitment } = await createSubscription(person, {
    label: 'Gym',
    actor: { name: 'Club', create: true },
    accountId: checking.id,
    amount: '30',
    periodUnit: 'month',
    firstDueOn: '2026-03-15',
  })
  const income = {
    happenedOn: '2026-02-12',
    amount: '40',
    sourceActor: { id: client.id },
    targetAccountId: checking.id,
  }
  const [paid, reserved] = [{ invoiceId: invoice.id }, { reservesCommitmentId: commitment.id }]
  const refusedBoth = refusal('reserve_has_no_invoice')
  await assert.rejects(declareMovement(person, { ...income, ...paid, ...reserved }), refusedBoth)
  for (const [first, second] of [
    [paid, reserved],
    [reserved, paid],
  ]) {
    const { id } = await declared({ ...income, ...first })
    await assert.rejects(correctMovement(person, { id, ...second }), refusedBoth)
  }
})

test('of several faults, the same one is always told: who owes, what is paid back, then the rest', async () => {
  const checking = await accountOf('Checking')
  const [lea, marc] = [
    await createActor(person, { name: 'Lea' }),
    await createActor(person, { name: 'Marc' }),
  ]
  const nobody = '00000000-0000-4000-8000-000000000000'
  const dinner = await declared({
    happenedOn: '2026-02-10',
    amount: '50',
    sourceAccountId: checking.id,
    targetActor: { name: 'Restaurant', create: true },
    refundShares: [{ debtor: { id: lea.id }, amount: '25' }],
  })
  const [owed] = (await movements(person, { ids: [dinner.id] })).movements
  const income = {
    happenedOn: '2026-02-12',
    amount: '25',
    sourceActor: { id: marc.id },
    targetAccountId: checking.id,
  }
  const faults = [
    { refundShares: [{ debtor: { id: nobody }, amount: '5' }] },
    { refundsShareId: owed?.shares[0]?.id },
    { vatAmount: '30' },
  ]
  const { id } = await declared(income)
  for (const code of ['actor_not_found', 'refund_other_debtor', 'vat_outside_amount'] as const) {
    const said = Object.assign({}, ...faults)
    await assert.rejects(declareMovement(person, { ...income, ...said }), refusal(code), code)
    await assert.rejects(correctMovement(person, { id, ...said }), refusal(code), code)
    faults.shift()
  }
})

test('a movement said to be about no month counts in the month of its day', async () => {
  const checking = await accountOf('Checking')
  const movement = await declared({
    happenedOn: '2026-02-01',
    amount: '30',
    sourceAccountId: checking.id,
    targetActor: { name: 'Shop', create: true },
    accrualMonth: null,
  })
  assert.equal(movement.accrualMonth, null)
})

test('inherits the activity from the external actor at write time, overridable', async () => {
  const checking = await accountOf('Checking')
  const freelance = await createActivity(userId, { name: 'Freelance' })
  const client = await createActor(person, { name: 'ACME', activityId: freelance.id })

  const inherited = await declared({
    happenedOn: '2026-02-01',
    amount: '1200',
    sourceActor: { id: client.id },
    targetAccountId: checking.id,
  })
  const overridden = await declared({
    happenedOn: '2026-02-02',
    amount: '50',
    sourceActor: { id: client.id },
    targetAccountId: checking.id,
    activityId: null,
  })

  assert.equal(inherited.activityId, freelance.id)
  assert.equal(overridden.activityId, null)
})

test('inherits the activity from the account when the actor carries none', async () => {
  const activity = await createActivity(userId, { name: 'Conseil', kind: 'business' })
  const pro = await accountOf('Pro')
  await setActivityAccounts(userId, activity.id, [pro.id])
  const personal = await accountOf('Perso')
  const supplier = await createActor(person, { name: 'Fournisseur' })
  const client = await createActor(person, { name: 'Client', activityId: activity.id })

  // The account an expense left and the account an income reached each pass
  // their activity on; the actor still wins when it carries one.
  const expense = await declared({
    happenedOn: '2026-03-01',
    amount: '40',
    sourceAccountId: pro.id,
    targetActor: { id: supplier.id },
  })
  const income = await declared({
    happenedOn: '2026-03-02',
    amount: '900',
    sourceActor: { id: supplier.id },
    targetAccountId: pro.id,
  })
  const fromPersonal = await declared({
    happenedOn: '2026-03-03',
    amount: '900',
    sourceActor: { id: client.id },
    targetAccountId: personal.id,
  })
  assert.equal(expense.activityId, activity.id)
  assert.equal(income.activityId, activity.id)
  assert.equal(fromPersonal.activityId, activity.id)

  // Paying oneself is a transfer between the activity's account and a personal
  // one: it belongs to neither side, so it inherits nothing.
  const draw = await declared({
    happenedOn: '2026-03-04',
    amount: '500',
    sourceAccountId: pro.id,
    targetAccountId: personal.id,
  })
  assert.equal(draw.activityId, null)

  // And an explicit null still means "none", against both inheritances.
  const excluded = await declared({
    happenedOn: '2026-03-05',
    amount: '15',
    sourceAccountId: pro.id,
    targetActor: { id: supplier.id },
    activityId: null,
  })
  assert.equal(excluded.activityId, null)
})

test('a shared account designates no activity, and the movement waits to be told', async () => {
  const conseil = await createActivity(userId, { name: 'Conseil', kind: 'business' })
  const photo = await createActivity(userId, { name: 'Photo', kind: 'business' })
  const shared = await accountOf('Courant')
  await setActivityAccounts(userId, conseil.id, [shared.id])
  await setActivityAccounts(userId, photo.id, [shared.id])
  const supplier = await createActor(person, { name: 'Fournisseur' })
  const expense = { amount: '40', sourceAccountId: shared.id, targetActor: { id: supplier.id } }

  // Two activities live here, so the account says nothing: guessing one of
  // them would file the money under whichever was declared first.
  const undecided = await declared({ ...expense, happenedOn: '2026-03-01' })
  assert.equal(undecided.activityId, null)

  // Naming it is the correction, and it is the only one.
  const told = await declared({ ...expense, happenedOn: '2026-03-02', activityId: photo.id })
  assert.equal(told.activityId, photo.id)

  // The account goes back to designating one as soon as one is left on it.
  await setActivityAccounts(userId, photo.id, [])
  const inherited = await declared({ ...expense, happenedOn: '2026-03-03' })
  assert.equal(inherited.activityId, conseil.id)
})

test('refuses a movement dated after the activity closed', async () => {
  const activity = await createActivity(userId, { name: 'Conseil', kind: 'business' })
  const account = await accountOf('Courant')
  const client = await createActor(person, { name: 'Client', activityId: activity.id })
  await closeActivity(userId, activity.id, '2026-06-30')
  const income = { amount: '900', sourceActor: { id: client.id }, targetAccountId: account.id }

  await assert.rejects(
    declareMovement(person, { ...income, happenedOn: '2026-07-01' }),
    refusal('activity_closed'),
  )
  // What happened while it was open still declares, and so does what belongs
  // to no activity: the close is about the activity, not about the account.
  const inTime = await declared({ ...income, happenedOn: '2026-06-30' })
  assert.equal(inTime.activityId, activity.id)
  const later = await declared({ ...income, happenedOn: '2026-07-01', activityId: null })
  assert.equal(later.activityId, null)
})

test('a claim needs an amount, an actor, and an expense to sit on', async () => {
  const account = await accountOf('Checking')
  const savings = await accountOf('Savings', 'savings')
  const restaurant = await createActor(person, { name: 'Restaurant' })
  const friend = await createActor(person, { name: 'Alex' })
  const base = { happenedOn: '2026-08-22', amount: '30', sourceAccountId: account.id }
  const debtor = { id: friend.id }

  await assert.rejects(
    declareMovement(person, {
      ...base,
      targetActor: { id: restaurant.id },
      refundShares: [{ debtor, amount: '' }],
    }),
    refusal('advance_needs_amount'),
  )
  await assert.rejects(
    declareMovement(person, {
      ...base,
      targetActor: { id: restaurant.id },
      refundShares: [{ debtor: { name: '', create: true }, amount: '10' }],
    }),
    refusal('advance_needs_actor'),
  )
  await assert.rejects(
    declareMovement(person, {
      ...base,
      targetActor: { id: restaurant.id },
      refundShares: [{ debtor, amount: '31' }],
    }),
    refusal('advance_amount_too_large'),
  )
  // A transfer between owned accounts cannot be owed back by anyone.
  await assert.rejects(
    declareMovement(person, {
      ...base,
      targetAccountId: savings.id,
      refundShares: [{ debtor, amount: '10' }],
    }),
    refusal('advance_is_expense'),
  )
})

test('a deferred purchase belongs to the activity it was bought under, and says whether its debit is stated', async () => {
  const { checking, card, shop } = await deferredCard()
  // Closed at the end of June: a purchase of the 26th is debited on July
  // 31st, after the close, and still belongs to it.
  const activity = await createActivity(userId, { name: 'Side project' })
  await closeActivity(userId, activity.id, '2026-06-30')
  const bought = { sourceAccountId: checking.id, targetActor: { id: shop.id }, cardId: card.id }
  const purchase = await declared({
    ...bought,
    happenedOn: '2026-06-26',
    amount: '40',
    activityId: activity.id,
  })
  assert.equal(purchase.happenedOn, '2026-07-31')
  assert.equal(purchase.activityId, activity.id)
  assert.equal(purchase.awaitingDebit, true)
  await assert.rejects(
    declareMovement(person, {
      ...bought,
      happenedOn: '2026-07-01',
      amount: '40',
      activityId: activity.id,
    }),
    refusal('activity_closed'),
  )

  // Declared after its statement was validated, it is already in the balance.
  const [statement] = (await cardStatements(person, { cardId: card.id })).statements
  await validateStatement(person, { id: statement?.id ?? '', debitedOn: '2026-07-31' })
  const late = await declared({ ...bought, happenedOn: '2026-07-02', amount: '10' })
  assert.equal(late.happenedOn, '2026-07-31')
  assert.equal(late.awaitingDebit, false)
})

test('a merchant refund comes back through the card, an advance comes back to the account', async () => {
  const { checking, card, shop } = await deferredCard()
  const friend = await createActor(person, { name: 'Friend' })

  const merchantRefund = await declared({
    happenedOn: '2026-09-27',
    amount: '15',
    sourceActor: { id: shop.id },
    targetAccountId: checking.id,
    cardId: card.id,
  })
  assert.equal(merchantRefund.happenedOn, '2026-10-30')

  const advance = await declared({
    happenedOn: '2026-09-26',
    amount: '80',
    sourceAccountId: checking.id,
    targetActor: { id: shop.id },
    cardId: card.id,
    refundShares: [{ debtor: { id: friend.id }, amount: '40' }],
    refundedNow: true,
  })
  const [refund] = (await movements(person, { actorId: friend.id })).movements
  assert.equal(refund?.refundsMovementId, advance.id)
  assert.equal(refund?.cardId, null)
  assert.equal(refund?.happenedOn, '2026-09-26')

  await assert.rejects(
    declareMovement(person, {
      happenedOn: '2026-09-28',
      amount: '40',
      sourceActor: { id: friend.id },
      targetAccountId: checking.id,
      refundsMovementId: advance.id,
      cardId: card.id,
    }),
    refusal('refund_has_no_card'),
  )
})

test('an attached movement counts in its month for analysis and in its day for balances', async () => {
  const account = await accountOf('Checking')
  const employer = await createActor(person, { name: 'Employer' })

  // August's salary, paid on the 2nd of September.
  await declareMovement(person, {
    happenedOn: '2026-09-02',
    amount: '2400',
    sourceActor: { id: employer.id },
    targetAccountId: account.id,
    accrualMonth: '2026-08',
  })

  const augustCash = await flowTotals(userId, '2026-08-01', '2026-08-31')
  const augustAccrual = await flowTotals(userId, '2026-08-01', '2026-08-31', 'accrual')
  assert.equal(augustCash.income, '0.00')
  assert.equal(augustAccrual.income, '2400.00')

  const septemberCash = await flowTotals(userId, '2026-09-01', '2026-09-30')
  const septemberAccrual = await flowTotals(userId, '2026-09-01', '2026-09-30', 'accrual')
  assert.equal(septemberCash.income, '2400.00')
  assert.equal(septemberAccrual.income, '0.00')

  // The money is still on the account the day it arrived, and not before: no
  // reading of the analysis moves a euro.
  const [firstOfSeptember] = await dailyBalance(person, { from: '2026-09-01', to: '2026-09-01' })
  assert.equal(firstOfSeptember?.balance.amount, '0.00')
  const check = await recordBalanceCheck(person, {
    accountId: account.id,
    declaredBalance: '0',
    checkedOn: '2026-09-01',
  })
  assert.equal(check.gap.amount, '0.00')
})

test('an expense of the day counts in the balance of the day', async () => {
  // Already November 1st in Auckland, still October 31st in New York.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:30:00Z') })
  await setTimeZone(person, { timeZone: 'Pacific/Auckland' })
  const aucklander = await contextFor(userId)
  const checking = await createAccount(person, {
    name: 'Checking',
    behavior: 'payment',
    openingBalance: '1000',
    openedOn: '2026-01-01',
  })
  const balance = async () =>
    (await accounts(await contextFor(userId), {})).find(({ id }) => id === checking.id)?.balance.amount

  await declareMovement(aucklander, {
    happenedOn: aucklander.today,
    amount: '40',
    sourceAccountId: checking.id,
    targetActor: { name: 'Shop', create: true },
  })
  const [expense] = (await movements(person, {})).movements
  assert.equal(expense?.happenedOn, '2026-11-01')
  assert.equal(await balance(), '960.00')

  // Back where it is still October, that expense has not happened yet.
  await setTimeZone(aucklander, { timeZone: 'America/New_York' })
  assert.equal(await balance(), '1000.00')
})
