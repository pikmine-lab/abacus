import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeActivity, createActivity, setActivityAccounts } from '@abacus/core/services/catalog'
import { declareAsset, listOperations } from '@abacus/core/services/investments'
import { spendingBreakdown } from '@abacus/core/services/reports'
import { plansOf } from '@abacus/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  accounts,
  type Context,
  cancelCommitment,
  changeCommitmentAccount,
  closeAccount,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createCard,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  declareMovement,
  deleteMovement,
  editCommitment,
  financingSchedule,
  movements,
  Refusal,
  type RefusalCode,
  skipOccurrence,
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
/** What every commitment of the person is paid from, and to. */
let checking: string
let shop: string

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
  checking = (
    await createAccount(person, {
      name: 'Checking',
      behavior: 'payment',
      openingBalance: '1000',
      openedOn: '2026-01-01',
    })
  ).id
  shop = (await createActor(person, { name: 'Shop' })).id
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal =
  (code: RefusalCode, values: Record<string, string> = {}) =>
  (error: unknown) => {
    assert.ok(error instanceof Refusal, String(error))
    assert.deepEqual([error.code, error.values], [code, values])
    return true
  }

const eur = (amount: string) => ({ amount, currency: 'EUR' })

const subscription = async (more: Partial<Parameters<typeof createSubscription>[1]> = {}) =>
  (
    await createSubscription(person, {
      label: 'Streaming',
      actor: { id: shop },
      accountId: checking,
      amount: '13.49',
      periodUnit: 'month',
      firstDueOn: '2026-05-01',
      ...more,
    })
  ).commitment.id

/** A financing of these lines, in the order of the contract. */
const financing = async (
  installments: { dueOn: string; amount: string }[],
  more: Partial<Parameters<typeof createFinancing>[1]> = {},
) =>
  (
    await createFinancing(person, {
      label: 'Kitchen',
      actor: { id: shop },
      accountId: checking,
      installmentsTotal: installments.length,
      firstDueOn: installments[0]?.dueOn ?? assert.fail('a financing has lines'),
      installments,
      ...more,
    })
  ).commitment.id

/** The lines of a financing, in the order of the contract. */
const linesOf = async (id: string) => (await financingSchedule(person, { id })).installments

const UNEVEN = [
  { dueOn: '2026-02-01', amount: '1500' },
  { dueOn: '2026-03-05', amount: '900' },
  { dueOn: '2026-05-20', amount: '600' },
]

/** A plan of 100 a month from the checking account, what it feeds and what it buys. */
async function placement() {
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const fund = await declareAsset(person.userId, { name: 'Index fund' })
  const { commitment: plan } = await createInvestmentPlan(person, {
    label: 'Monthly fund',
    accountId: checking,
    targetAccountId: broker.id,
    asset: { id: fund.id },
    amount: '100',
    periodUnit: 'month',
    firstDueOn: '2026-02-02',
  })
  return { plan: plan.id, broker: broker.id, fund: fund.id }
}

/** Cut off on the 25th, debited on the last working day of the month. */
const deferredCard = async () =>
  (
    await createCard(person, {
      name: 'Gold',
      accountId: checking,
      expiryMonth: '2029-09',
      debitMode: 'deferred',
      statementDay: 25,
      statementShift: 'none',
      debitDay: 31,
      debitShift: 'previous',
    })
  ).id

const accountNamed = async (name: string) => (await createAccount(person, { name, behavior: 'payment' })).id

const balanceOf = async (id: string) =>
  (await accounts(person, {})).find((account) => account.id === id)?.balance.amount

/** Everything a confirmation may write. */
async function written() {
  const sql = db()
  return {
    commitments: [...(await sql`select * from commitments.commitment order by id`)],
    events: [...(await sql`select * from commitments.commitment_event order by id`)],
    installments: [...(await sql`select * from commitments.financing_installment order by id`)],
    payments: [...(await sql`select * from commitments.payment order by movement_id`)],
    movements: [...(await sql`select * from ledger.movement order by id`)],
    cash: [...(await sql`select * from ledger.cash_entry order by id`)],
    shares: [...(await sql`select * from advance_share order by id`)],
    operations: [...(await sql`select * from investment_operation order by id`)],
  }
}

type Said = Omit<Parameters<typeof confirmOccurrence>[1], 'id'>

async function refusesAndWritesNothing(
  id: string,
  said: Said,
  code: RefusalCode,
  values?: Record<string, string>,
) {
  const before = await written()
  await assert.rejects(confirmOccurrence(person, { id, ...said }), refusal(code, values))
  assert.deepEqual(await written(), before, `${code}: something was written`)
}

test('confirming an occurrence writes its movement, and says what it settled and what follows', async () => {
  const id = await subscription()
  const { movement, ...rest } = await confirmOccurrence(person, { id })

  assert.deepEqual(movement, {
    id: movement.id,
    kind: 'expense',
    happenedOn: '2026-05-01',
    purchasedOn: null,
    awaitingDebit: false,
    amount: eur('13.49'),
    original: null,
    vat: null,
    sourceAccountId: checking,
    sourceActorId: null,
    targetAccountId: null,
    targetActorId: shop,
    categoryId: null,
    cardId: null,
    note: null,
    accrualMonth: null,
    ghost: false,
    activityId: null,
    invoiceId: null,
    commitmentId: id,
    reservesCommitmentId: null,
    refundsShareId: null,
    balanceCheckId: null,
  })
  assert.deepEqual(rest, {
    operation: null,
    settled: {
      dueOn: '2026-05-01',
      expected: eur('13.49'),
      differs: false,
      usualChanged: false,
      leftInCash: null,
    },
    nextDueOn: '2026-06-01',
  })
  const { payments } = await written()
  assert.deepEqual(payments, [{ movementId: movement.id, commitmentId: id }])
})

test('a recurring income is confirmed into an income, on the account it moved to', async () => {
  const id = await subscription({ label: 'Salary', direction: 'incoming', amount: '2500' })
  const joint = await accountNamed('Joint')
  await changeCommitmentAccount(person, { id, accountId: joint, effectiveOn: '2026-06-01' })

  for (const account of [checking, joint]) {
    const { movement } = await confirmOccurrence(person, { id })
    assert.deepEqual(
      [movement.kind, movement.sourceActorId, movement.targetAccountId],
      ['income', shop, account],
    )
  }
})

test('an occurrence is about the month it was due, said only when it is paid in another one', async () => {
  const id = await subscription({ label: 'Rent', amount: '900', firstDueOn: '2026-09-01' })

  // September's rent, debited two days early, then October's, three days late.
  const early = await confirmOccurrence(person, { id, happenedOn: '2026-08-30' })
  assert.deepEqual([early.movement.happenedOn, early.movement.accrualMonth], ['2026-08-30', '2026-09'])
  assert.equal(early.settled.dueOn, '2026-09-01')
  const late = await confirmOccurrence(person, { id, happenedOn: '2026-10-04' })
  assert.deepEqual([late.movement.happenedOn, late.movement.accrualMonth], ['2026-10-04', null])

  const spent = async (from: string, to: string) =>
    (await spendingBreakdown(person.userId, from, to, 'actor', 'expense', 'accrual')).map(
      ({ gross }) => gross,
    )
  assert.deepEqual(await spent('2026-08-01', '2026-08-31'), [])
  assert.deepEqual(await spent('2026-09-01', '2026-09-30'), ['900.00'])
  assert.deepEqual(await spent('2026-10-01', '2026-10-31'), ['900.00'])
})

test('another amount is kept as the truth, and becomes the usual one only when it is said so', async () => {
  const id = await subscription()

  const once = await confirmOccurrence(person, { id, amount: '15' })
  assert.deepEqual(once.movement.amount, eur('15.00'))
  assert.deepEqual([once.settled.expected, once.settled.differs], [eur('13.49'), true])
  assert.equal(once.settled.usualChanged, false)

  const forGood = await confirmOccurrence(person, { id, amount: '16.5', usualFromNowOn: true })
  assert.deepEqual([forGood.settled.expected, forGood.settled.usualChanged], [eur('13.49'), true])
  assert.deepEqual((await confirmOccurrence(person, { id })).settled.expected, eur('16.50'))
  const { events } = await written()
  assert.deepEqual(
    events.filter(({ type }) => type === 'price_changed').map((e) => [e.occurredOn, e.amount, e.currency]),
    [['2026-06-01', '16.50', 'EUR']],
  )
})

test('a financing is confirmed line by line, each for its own amount, until none is left', async () => {
  const id = await financing(UNEVEN)
  const lines = await linesOf(id)

  const deposit = await confirmOccurrence(person, { id, dueOn: '2026-02-01', installmentId: lines[0]!.id })
  assert.deepEqual([deposit.movement.happenedOn, deposit.movement.amount], ['2026-02-01', eur('1500.00')])
  assert.equal(deposit.nextDueOn, '2026-03-05')

  // Its amounts are its lines: no confirmation makes one the usual amount.
  const second = await confirmOccurrence(person, {
    id,
    amount: '950',
    happenedOn: '2026-03-07',
    usualFromNowOn: true,
  })
  assert.deepEqual(second.settled, {
    dueOn: '2026-03-05',
    expected: eur('900.00'),
    differs: true,
    usualChanged: false,
    leftInCash: null,
  })
  const last = await confirmOccurrence(person, { id })
  assert.deepEqual([last.settled.expected, last.nextDueOn], [eur('600.00'), null])

  assert.deepEqual(
    (await linesOf(id)).map(({ dueOn, amount, movementId }) => [dueOn, amount, movementId]),
    [
      ['2026-02-01', eur('1500.00'), deposit.movement.id],
      ['2026-03-07', eur('950.00'), second.movement.id],
      ['2026-05-20', eur('600.00'), last.movement.id],
    ],
  )
  await refusesAndWritesNothing(id, {}, 'financing_settled')
})

test('the line confirmed is the oldest one due, whatever the order of the contract', async () => {
  const id = await financing([
    { dueOn: '2026-05-10', amount: '100' },
    { dueOn: '2026-03-10', amount: '150' },
    { dueOn: '2026-04-10', amount: '160' },
  ])
  const { movement, nextDueOn } = await confirmOccurrence(person, { id })
  assert.deepEqual(
    [movement.happenedOn, movement.amount, nextDueOn],
    ['2026-03-10', eur('150.00'), '2026-04-10'],
  )
})

test('deleting the movement of a confirmed line lets it be confirmed again', async () => {
  const id = await financing(UNEVEN)
  const { movement } = await confirmOccurrence(person, { id })
  await deleteMovement(person, { id: movement.id })

  const again = await confirmOccurrence(person, { id, dueOn: '2026-02-01' })
  assert.deepEqual([again.settled.dueOn, again.nextDueOn], ['2026-02-01', '2026-03-05'])
})

test('an occurrence lands on the account in force the day it was paid', async () => {
  const joint = await accountNamed('Joint')
  const streaming = await subscription()
  const kitchen = await financing(UNEVEN)
  await changeCommitmentAccount(person, { id: streaming, accountId: joint, effectiveOn: '2026-06-01' })
  await changeCommitmentAccount(person, { id: kitchen, accountId: joint, effectiveOn: '2026-03-05' })

  const paidFrom = async (id: string, said: Said = {}) =>
    (await confirmOccurrence(person, { id, ...said })).movement.sourceAccountId
  assert.equal(await paidFrom(streaming), checking)
  // Due after the move, paid the day before it.
  assert.equal(await paidFrom(streaming, { happenedOn: '2026-05-31' }), checking)
  assert.equal(await paidFrom(streaming), joint)
  assert.deepEqual([await paidFrom(kitchen), await paidFrom(kitchen)], [checking, joint])
})

test('billed to a deferred card, an occurrence is a purchase its statement debits', async () => {
  const id = await subscription({ firstDueOn: '2026-09-26', cardId: await deferredCard() })
  const { movement } = await confirmOccurrence(person, { id })

  assert.deepEqual(
    [movement.purchasedOn, movement.happenedOn, movement.awaitingDebit, movement.accrualMonth],
    ['2026-09-26', '2026-10-30', true, null],
  )
  assert.ok(movement.cardId)
})

test('an occurrence that lands on another account than the one of its card is paid without it', async () => {
  const id = await subscription({ firstDueOn: '2026-09-26', cardId: await deferredCard() })
  const joint = await accountNamed('Joint')
  await changeCommitmentAccount(person, { id, accountId: joint, effectiveOn: '2026-09-01' })

  const { movement } = await confirmOccurrence(person, { id })
  assert.deepEqual(
    [movement.sourceAccountId, movement.cardId, movement.happenedOn],
    [joint, null, '2026-09-26'],
  )
})

test('a line charged to a deferred card keeps the day it was charged, even once its debit is stated', async () => {
  const card = await deferredCard()
  const id = await financing(
    [
      { dueOn: '2026-01-26', amount: '300' },
      { dueOn: '2026-02-26', amount: '300' },
    ],
    { cardId: card },
  )
  const { movement } = await confirmOccurrence(person, { id })
  assert.deepEqual([movement.purchasedOn, movement.happenedOn], ['2026-01-26', '2026-02-27'])
  const charged = async () => (await linesOf(id))[0]
  assert.deepEqual([(await charged())?.dueOn, (await charged())?.movementId], ['2026-01-26', movement.id])

  const [stored] = await db()<[{ cardStatementId: string }]>`
    select card_statement_id from ledger.movement where id = ${movement.id}
  `
  await validateStatement(person, { id: stored.cardStatementId, debitedOn: '2026-02-26' })
  assert.equal((await charged())?.dueOn, '2026-01-26')
})

test('each occurrence carries the shares its commitment states, and an amount below them is refused', async () => {
  const [employer, flatmate] = [
    (await createActor(person, { name: 'Employer' })).id,
    (await createActor(person, { name: 'Flatmate' })).id,
  ]
  const id = await subscription({
    label: 'Transit pass',
    amount: '80',
    refundShares: [
      { debtor: { id: employer }, amount: '40' },
      { debtor: { id: flatmate }, amount: '20' },
    ],
  })
  await refusesAndWritesNothing(id, { amount: '59.99' }, 'advance_amount_too_large')

  const { movement } = await confirmOccurrence(person, { id })
  const owed = async () => {
    const { shares } = await written()
    return shares
      .filter(({ movementId }) => movementId === movement.id)
      .map(({ debtorActorId, amount }) => [debtorActorId, amount])
      .sort()
  }
  assert.deepEqual(
    await owed(),
    [
      [employer, '40.00'],
      [flatmate, '20.00'],
    ].sort(),
  )
  // Paid back like any expense advanced for someone.
  const { movement: refund } = await declareMovement(person, {
    happenedOn: '2026-05-10',
    amount: '40',
    sourceActor: { id: employer },
    targetAccountId: checking,
    refundsMovementId: movement.id,
  })
  assert.ok(refund.refundsShareId)
})

test('the shares of a line are held against what was paid of it, before it counts in the claims on the total', async () => {
  const [parent, flatmate] = [
    (await createActor(person, { name: 'Parent' })).id,
    (await createActor(person, { name: 'Flatmate' })).id,
  ]
  const id = await financing(
    [
      { dueOn: '2026-02-01', amount: '100' },
      { dueOn: '2026-03-01', amount: '100' },
    ],
    {
      refundShares: [
        { debtor: { id: parent }, amount: '120', perOccurrence: false },
        { debtor: { id: flatmate }, amount: '40', perOccurrence: true },
      ],
    },
  )
  // Once settled, the claim on the total leaves 24 of these 60 to share.
  const { movement } = await confirmOccurrence(person, { id, amount: '60' })
  const { shares } = await written()
  assert.deepEqual(
    shares.filter(({ movementId }) => movementId === movement.id).map(({ amount }) => amount),
    ['40.00'],
  )
})

test('an occurrence takes the activity of its commitment, and none when it has none', async () => {
  const garden = await createActivity(person.userId, { name: 'Garden', kind: 'business' })
  // The account carries one activity: an expense declared by hand would inherit it.
  await setActivityAccounts(person.userId, garden.id, [checking])
  const personal = await subscription()
  const tools = await subscription({ label: 'Tools', activityId: garden.id })

  assert.equal((await confirmOccurrence(person, { id: personal })).movement.activityId, null)
  assert.equal((await confirmOccurrence(person, { id: tools })).movement.activityId, garden.id)

  await closeActivity(person.userId, garden.id, '2026-05-31')
  await refusesAndWritesNothing(tools, {}, 'activity_closed')
  // Paid while it was still open, the June one belongs to it.
  const { movement } = await confirmOccurrence(person, { id: tools, happenedOn: '2026-05-31' })
  assert.equal(movement.activityId, garden.id)
})

test('a placement writes the transfer and the purchase it funded, in one go', async () => {
  const { plan, broker, fund } = await placement()
  const { movement, operation, settled, nextDueOn } = await confirmOccurrence(person, {
    id: plan,
    quantity: '1.2345',
  })

  assert.deepEqual(
    [movement.kind, movement.sourceAccountId, movement.targetAccountId, movement.amount],
    ['transfer', checking, broker, eur('100.00')],
  )
  assert.deepEqual([movement.commitmentId, movement.categoryId], [plan, null])
  assert.deepEqual(operation, { quantity: '1.23450000', amount: eur('100.00') })
  assert.deepEqual([settled.leftInCash, nextDueOn], [null, '2026-03-02'])

  const [bought] = await listOperations(person.userId)
  assert.deepEqual(
    [bought?.type, bought?.accountId, bought?.assetId, bought?.operatedOn, bought?.movementId],
    ['buy', broker, fund, '2026-02-02', movement.id],
  )
  // The money left one account, and the other holds the fund rather than the cash.
  assert.deepEqual([await balanceOf(checking), await balanceOf(broker)], ['900.00', '0.00'])
  const { cash } = await written()
  assert.deepEqual(
    cash.map((entry) => [entry.accountId, entry.happenedOn, entry.amount]),
    [[broker, '2026-02-02', '-100.00']],
  )
})

test('what a purchase did not use stays in the cash of the account', async () => {
  const { plan, broker } = await placement()
  const { movement, operation, settled } = await confirmOccurrence(person, {
    id: plan,
    quantity: '2',
    investedAmount: '96',
    happenedOn: '2026-03-04',
  })
  assert.deepEqual([movement.amount, operation?.amount], [eur('100.00'), eur('96.00')])
  assert.deepEqual(settled.leftInCash, eur('4.00'))
  // A transfer is about no month, whatever the one it was due in.
  assert.equal(movement.accrualMonth, null)
  assert.equal(await balanceOf(broker), '4.00')
})

test('a placement needs a quantity and an amount that can be kept', async () => {
  const { plan } = await placement()
  await refusesAndWritesNothing(plan, {}, 'needs_quantity')
  for (const quantity of [
    '0',
    '-1',
    'two',
    '',
    'NaN',
    '1e3',
    '0.000000004',
    '1000000000000',
    '999999999999.999999999',
  ])
    await refusesAndWritesNothing(plan, { quantity }, 'needs_quantity')
  for (const investedAmount of ['0', '0.004', '-5', 'all', '9999999999.995'])
    await refusesAndWritesNothing(plan, { quantity: '1', investedAmount }, 'bad_amount')

  const { operation } = await confirmOccurrence(person, { id: plan, quantity: '999999999999.99' })
  assert.equal(operation?.quantity, '999999999999.99000000')
})

test('a quantity is kept to its eight decimals, whatever a number would make of it', async () => {
  const { plan } = await placement()
  for (const quantity of ['123456789012.12345678', '0.00000001', '90071992547.40993001']) {
    const { operation } = await confirmOccurrence(person, { id: plan, quantity })
    assert.equal(operation?.quantity, quantity)
  }
})

test('a placement buys what an image that knows only its column said last', async () => {
  const { plan, fund } = await placement()
  const other = await declareAsset(person.userId, { name: 'Bond fund' })
  const bought = async () => {
    const { movement } = await confirmOccurrence(person, { id: plan, quantity: '1' })
    const { assetId } = (await listOperations(person.userId)).find((o) => o.movementId === movement.id)!
    assert.equal((await plansOf(db(), person.userId)).get(plan), assetId)
    return assetId
  }
  assert.equal(await bought(), fund)
  await db()`update commitments.commitment set asset_id = ${other.id} where id = ${plan}`
  assert.equal(await bought(), other.id)
  await db()`delete from investments.plan`
  assert.equal(await bought(), other.id)
})

test('a commitment named in capitals keeps its activity and what it buys', async () => {
  const garden = await createActivity(person.userId, { name: 'Garden', kind: 'business' })
  const { plan, fund } = await placement()
  await editCommitment(person, { id: plan, activityId: garden.id })
  const { movement } = await confirmOccurrence(person, { id: plan.toUpperCase(), quantity: '1' })
  assert.equal(movement.activityId, garden.id)
  assert.equal((await listOperations(person.userId))[0]?.assetId, fund)
})

test('a purchase that is refused takes its transfer with it', async () => {
  const { plan, broker } = await placement()
  // The transfer is older than the closing, and goes through; a closed account buys nothing.
  await closeAccount(person, { id: broker, closedOn: '2026-02-15' })
  await refusesAndWritesNothing(plan, { quantity: '1' }, 'account_closed')
})

test('what is over, already settled or not next is refused, and nothing is written', async () => {
  const id = await subscription()
  await confirmOccurrence(person, { id, dueOn: '2026-05-01' })
  const next = { nextDueOn: '2026-06-01' }
  await refusesAndWritesNothing(id, { dueOn: '2026-05-01' }, 'occurrence_settled', next)
  await refusesAndWritesNothing(id, { dueOn: '2026-07-01' }, 'occurrence_not_next', next)
  await cancelCommitment(person, { id, effectiveOn: '2026-05-15' })
  await refusesAndWritesNothing(id, {}, 'cancelled')

  const kitchen = await financing(UNEVEN)
  const other = await financing(UNEVEN)
  const [first, second] = await linesOf(kitchen)
  const [foreign] = await linesOf(other)
  await refusesAndWritesNothing(kitchen, { installmentId: second!.id }, 'occurrence_not_next', {
    nextDueOn: '2026-02-01',
  })
  await refusesAndWritesNothing(kitchen, { installmentId: foreign!.id }, 'installment_not_found')
  await confirmOccurrence(person, { id: kitchen, installmentId: first!.id })
  await refusesAndWritesNothing(kitchen, { installmentId: first!.id }, 'occurrence_settled', {
    nextDueOn: '2026-03-05',
  })
})

test('nobody confirms an occurrence of someone else, whichever way it is named', async () => {
  const kitchen = await financing(UNEVEN)
  const [line] = await linesOf(kitchen)
  const { plan } = await placement()
  const before = await written()

  for (const said of [
    { id: await subscription() },
    { id: kitchen, installmentId: line!.id },
    { id: plan, quantity: '1' },
  ]) {
    before.commitments = (await written()).commitments
    before.events = (await written()).events
    await assert.rejects(confirmOccurrence(stranger, said), refusal('commitment_not_found'))
    assert.deepEqual(await written(), before)
  }
})

test('a commitment kept out of the bounds of today is still confirmed', async () => {
  const id = await subscription()
  await db()`
    update commitments.commitment set label = ${'x'.repeat(300)}, period_count = 1000 where id = ${id}
  `
  assert.equal((await confirmOccurrence(person, { id })).nextDueOn, '2109-09-01')
})

/** The codes a batch of simultaneous calls was refused with; null for one that went through. */
const outcomes = async (calls: Promise<unknown>[]) =>
  (await Promise.allSettled(calls)).map((answer) => {
    if (answer.status === 'fulfilled') return null
    assert.ok(answer.reason instanceof Refusal, String(answer.reason))
    return answer.reason.code
  })

test('the same day confirmed five times at once is settled once, five confirmations without a day settle five', async () => {
  const id = await subscription()
  const five = (said: Said) => Array.from({ length: 5 }, () => confirmOccurrence(person, { id, ...said }))
  const paidOn = async () =>
    (await movements(person, { commitmentId: id })).movements.map(({ happenedOn }) => happenedOn).sort()

  const answers = await outcomes(five({ dueOn: '2026-05-01' }))
  assert.equal(answers.filter((code) => code === null).length, 1)
  assert.equal(answers.filter((code) => code === 'occurrence_settled').length, 4)
  assert.deepEqual(await paidOn(), ['2026-05-01'])

  assert.deepEqual(await outcomes(five({})), [null, null, null, null, null])
  assert.deepEqual(await paidOn(), [
    '2026-05-01',
    '2026-06-01',
    '2026-07-01',
    '2026-08-01',
    '2026-09-01',
    '2026-10-01',
  ])
})

test('one occurrence confirmed and skipped at once is either paid or passed', async () => {
  const id = await subscription()
  const seen = { id, dueOn: '2026-05-01' }
  const [confirmed, skipped] = await outcomes([confirmOccurrence(person, seen), skipOccurrence(person, seen)])
  assert.deepEqual([confirmed, skipped].sort(), [null, 'occurrence_settled'].sort())
  const { movements: paid, commitments } = await written()
  assert.equal(paid.length, confirmed === null ? 1 : 0)
  assert.equal(commitments[0]?.nextDueOn, '2026-06-01')
})

test('a confirmation that waited for a cancellation finds the commitment over', async () => {
  const id = await subscription()
  const waiting = async () => {
    const [row] = await db()<[{ blocked: number }]>`
      select count(*)::int as blocked from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    return row.blocked > 0
  }
  let confirmation: Promise<(string | null)[]> | undefined
  await inTransaction(async (tx) => {
    await tx`update commitments.commitment set cancelled_on = '2026-04-20' where id = ${id}`
    confirmation = outcomes([confirmOccurrence(person, { id })])
    while (!(await waiting())) await new Promise((resolve) => setTimeout(resolve, 5))
  })
  assert.deepEqual(await confirmation, ['cancelled'])
  assert.equal((await written()).movements.length, 0)
})

test('an occurrence draws from what was received for its commitment, and a refund of the total names it', async () => {
  const friend = await createActor(person, { name: 'Friend' })
  const received = async (links: Partial<Parameters<typeof declareMovement>[1]>) =>
    (
      await declareMovement(person, {
        happenedOn: '2026-01-02',
        amount: '60',
        sourceActor: { id: friend.id },
        targetAccountId: checking,
        ...links,
      })
    ).movement.id
  const id = await subscription({ amount: '79' })
  await received({ reservesCommitmentId: id })
  const { movement } = await confirmOccurrence(person, { id })
  const sofa = await financing(UNEVEN, {
    refundShares: [{ debtor: { id: friend.id }, amount: '300', perOccurrence: false }],
  })
  const [claim] = await db()<[{ id: string }]>`select id from advance_share where commitment_id = ${sofa}`
  const refund = await received({ refundsShareId: claim.id })

  const listed = new Map((await movements(person, {})).movements.map((row) => [row.id, row]))
  assert.deepEqual(listed.get(movement.id)?.drawn, eur('60.00'))
  assert.equal(listed.get(refund)?.refundsCommitmentId, sofa)
  assert.equal(listed.get(refund)?.refundsMovementId, null)
})
