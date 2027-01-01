import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createActivity } from '@abacus/core/services/catalog'
import { declareAsset } from '@abacus/core/services/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  closeAccount,
  commitments,
  confirmOccurrence,
  contextFor,
  correctMovement,
  createAccount,
  createActor,
  createCard,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  declareMovement,
  financingSchedule,
  movements,
  Refusal,
  type RefusalCode,
  reviseSchedule,
} from '../index.ts'
import { MAX_INSTALLMENTS } from '../vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let stranger: Context
/** What every financing of the person is paid from, and to. */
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
  checking = (await createAccount(person, { name: 'Checking', behavior: 'payment' })).id
  shop = (await createActor(person, { name: 'Shop' })).id
})
after(async () => {
  await empty()
  await closeDb()
})

const eur = (amount: string) => ({ amount, currency: 'EUR' })

type Line = Parameters<typeof reviseSchedule>[1]['installments'][number]
type Shares = NonNullable<Parameters<typeof createFinancing>[1]['refundShares']>

const THREE = [
  { dueOn: '2026-02-01', amount: '1500' },
  { dueOn: '2026-03-05', amount: '900' },
  { dueOn: '2026-04-05', amount: '600' },
]

/** A financing of these lines, in the order of the contract. */
const financing = async (
  installments: Line[] = THREE,
  more: { cardId?: string; refundShares?: Shares } = {},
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

/** Its schedule as a revision that changes nothing would send it. */
const linesOf = async (id: string): Promise<(Line & { id: string })[]> =>
  (await financingSchedule(person, { id })).installments.map((line) => ({
    id: line.id,
    dueOn: line.dueOn,
    amount: line.amount.amount,
  }))

/** Its schedule as a person reads it: what each line owes, when, and what paid it. */
const schedule = async (id: string) =>
  (await financingSchedule(person, { id })).installments.map(({ position, dueOn, amount, movementId }) => [
    position,
    dueOn,
    amount.amount,
    movementId,
  ])

const progressOf = async (id: string) =>
  (await commitments(person, { activeOnly: false })).commitments.find((one) => one.id === id)?.progress

const paid = async () => (await movements(person, {})).movements

/** Everything a revision may write. */
async function written() {
  const sql = db()
  return {
    commitments: [...(await sql`select * from commitments.commitment order by id`)],
    events: [...(await sql`select * from commitments.commitment_event order by id`)],
    installments: [...(await sql`select * from commitments.financing_installment order by id`)],
    payments: [...(await sql`select * from commitments.payment order by movement_id`)],
    movements: [...(await sql`select * from ledger.movement order by id`)],
    statements: [...(await sql`select * from ledger.card_statement order by id`)],
    shares: [...(await sql`select * from advance_share order by id`)],
  }
}

async function refusesAndWritesNothing(
  id: string,
  installments: Line[],
  code: RefusalCode,
  who: Context = person,
) {
  const before = await written()
  await assert.rejects(reviseSchedule(who, { id, installments }), (error) => {
    assert.ok(error instanceof Refusal, String(error))
    assert.equal(error.code, code)
    return true
  })
  assert.deepEqual(await written(), before, `${code}: something was written`)
}

test('a revision is the whole plan: it moves, adds and drops lines, and the financing follows', async () => {
  const id = await financing()
  const [first, second] = await linesOf(id)

  const { commitment } = await reviseSchedule(person, {
    id,
    installments: [
      { ...second!, dueOn: '2026-03-20', amount: '850.5' },
      { ...first! },
      { dueOn: '2026-01-15', amount: '100' },
    ],
  })

  assert.deepEqual(await schedule(id), [
    [1, '2026-03-20', '850.50', null],
    [2, '2026-02-01', '1500.00', null],
    [3, '2026-01-15', '100.00', null],
  ])
  // The next one is the oldest due, wherever it stands in the contract.
  assert.deepEqual(
    [commitment.id, commitment.installmentsTotal, commitment.totalAmount, commitment.amount],
    [id, 3, eur('2450.50'), eur('100.00')],
  )
  assert.equal(commitment.nextDueOn, '2026-01-15')
  assert.equal((await linesOf(id))[0]?.id, second?.id)
})

test('a paid line and its movement say the same thing, amount and day', async () => {
  const id = await financing()
  const { movement } = await confirmOccurrence(person, { id })
  const lines = await linesOf(id)

  const { commitment } = await reviseSchedule(person, {
    id,
    installments: lines.map((line, index) => (index === 0 ? { ...line, amount: '1400' } : line)),
  })
  assert.deepEqual(await paid(), [{ ...(await paid())[0]!, id: movement.id, amount: eur('1400.00') }])
  assert.deepEqual(commitment.totalAmount, eur('2900.00'))
  assert.deepEqual(await progressOf(id), {
    paid: 1,
    paidAmount: eur('1400.00'),
    remainingDue: eur('1500.00'),
  })

  const { commitment: moved } = await reviseSchedule(person, {
    id,
    installments: lines.map((line, index) =>
      index === 0 ? { ...line, dueOn: '2026-02-05', amount: '1400' } : line,
    ),
  })
  assert.deepEqual((await schedule(id))[0], [1, '2026-02-05', '1400.00', movement.id])
  assert.deepEqual(
    (await paid()).map(({ happenedOn, amount }) => [happenedOn, amount]),
    [['2026-02-05', eur('1400.00')]],
  )
  // What is next is still the first line due, not the paid one that moved.
  assert.equal(moved.nextDueOn, '2026-03-05')
})

test('a paid line that is dropped takes its movement and what others owed of it', async () => {
  const friend = await createActor(person, { name: 'Friend' })
  const id = await financing(THREE, {
    refundShares: [{ debtor: { id: friend.id }, amount: '50', perOccurrence: true }],
  })
  await confirmOccurrence(person, { id })
  const [, ...left] = await linesOf(id)

  const { commitment } = await reviseSchedule(person, { id, installments: left })

  assert.deepEqual([await paid(), (await written()).payments], [[], []])
  assert.equal((await db()`select from advance_share where movement_id is not null`).length, 0)
  assert.deepEqual([commitment.totalAmount, commitment.nextDueOn], [eur('1500.00'), '2026-03-05'])
  assert.deepEqual(await progressOf(id), {
    paid: 0,
    paidAmount: eur('0.00'),
    remainingDue: eur('1500.00'),
  })
})

test('a revision that leaves only paid lines closes the financing, and a new line opens it again', async () => {
  const id = await financing()
  await confirmOccurrence(person, { id })
  const [first] = await linesOf(id)

  const { commitment: closed } = await reviseSchedule(person, { id, installments: [first!] })
  assert.deepEqual([closed.settledOn, closed.installmentsTotal], ['2026-02-01', 1])

  const { commitment: open } = await reviseSchedule(person, {
    id,
    installments: [first!, { dueOn: '2026-06-01', amount: '20' }],
  })
  assert.deepEqual([open.settledOn, open.nextDueOn, open.amount], [null, '2026-06-01', eur('20.00')])
})

test('a paid line charged to a deferred card is dated on its purchase, and debited with its statement', async () => {
  const card = await createCard(person, {
    name: 'Gold',
    accountId: checking,
    expiryMonth: '2029-09',
    debitMode: 'deferred',
    statementDay: 25,
    statementShift: 'none',
    debitDay: 31,
    debitShift: 'previous',
  })
  const id = await financing(THREE, { cardId: card.id })
  await confirmOccurrence(person, { id })
  const lines = await linesOf(id)

  // After the cut-off: the purchase goes to the statement of the following month.
  await reviseSchedule(person, {
    id,
    installments: lines.map((line, index) => (index === 0 ? { ...line, dueOn: '2026-02-26' } : line)),
  })

  assert.deepEqual(
    (await paid()).map(({ purchasedOn, happenedOn }) => [purchasedOn, happenedOn]),
    [['2026-02-26', '2026-03-31']],
  )
  assert.equal((await schedule(id))[0]?.[1], '2026-02-26')
})

test('a paid line that was refunded stays on the schedule, and nothing else is revised', async () => {
  const flatmate = await createActor(person, { name: 'Flatmate' })
  const id = await financing(THREE, {
    refundShares: [{ debtor: { id: flatmate.id }, amount: '40', perOccurrence: true }],
  })
  const { movement } = await confirmOccurrence(person, { id })
  await declareMovement(person, {
    happenedOn: '2026-02-12',
    amount: '40',
    sourceActor: { id: flatmate.id },
    targetAccountId: checking,
    refundsMovementId: movement.id,
  })
  const [, second, third] = await linesOf(id)

  // The paid line is left out, and a kept one changes: neither goes through.
  await refusesAndWritesNothing(id, [{ ...second!, amount: '150' }, third!], 'refunded_movement')
})

test('a paid line is not revised below the VAT inside its movement', async () => {
  const { id: activityId } = await createActivity('first', {
    name: 'Consulting',
    kind: 'business',
    vatRegistered: true,
  })
  const id = await financing()
  const { movement } = await confirmOccurrence(person, { id })
  await correctMovement(person, { id: movement.id, activityId, vatAmount: '250' })
  const [first, ...others] = await linesOf(id)
  await refusesAndWritesNothing(id, [{ ...first!, amount: '200' }, ...others], 'vat_outside_amount')
  await reviseSchedule(person, { id, installments: [{ ...first!, amount: '300' }, ...others] })
  assert.deepEqual(
    (await paid()).map(({ amount, vat }) => [amount, vat]),
    [[eur('300.00'), eur('250.00')]],
  )
})

test('a plan is not revised below what others owe of it, and neither is one of its lines', async () => {
  const [lea, marc] = [
    await createActor(person, { name: 'Lea' }),
    await createActor(person, { name: 'Marc' }),
  ]
  const id = await financing(
    ['2026-07-01', '2026-08-01', '2026-09-01'].map((dueOn) => ({ dueOn, amount: '100' })),
    {
      refundShares: [
        { debtor: { id: lea.id }, amount: '150', perOccurrence: false },
        { debtor: { id: marc.id }, amount: '40', perOccurrence: true },
      ],
    },
  )
  const lines = await linesOf(id)
  await refusesAndWritesNothing(id, [{ dueOn: '2026-07-01', amount: '100' }], 'advance_amount_too_large')
  // Half of it is claimed on the total, and 40 more by Marc: 60 does not cover both.
  await refusesAndWritesNothing(
    id,
    [...lines.slice(1), { ...lines[0]!, amount: '60' }],
    'advance_amount_too_large',
  )

  // Within them it goes through, and what others owe stays as it was stated.
  const { shares } = await written()
  await reviseSchedule(person, { id, installments: [...lines, { dueOn: '2026-10-01', amount: '90' }] })
  assert.deepEqual((await written()).shares, shares)
})

/**
 * A financing of these lines, 120 of its total owed by Sam, whose first line is
 * paid, `owed` of that payment being owed by Kim.
 */
async function owedTwice(amounts: string[], owed: string) {
  const id = await financing(
    amounts.map((amount, index) => ({ dueOn: `2026-0${index + 2}-01`, amount })),
    { refundShares: [{ debtor: { name: 'Sam', create: true }, amount: '120', perOccurrence: false }] },
  )
  const { movement } = await confirmOccurrence(person, { id })
  await correctMovement(person, {
    id: movement.id,
    refundShares: [{ debtor: { name: 'Kim', create: true }, amount: owed }],
  })
  const [first, ...others] = await linesOf(id)
  return { id, first: first!, others }
}

test('what others owe of a paid line is held against its part of the new total: too much of it is refused', async () => {
  // Of 350, 120 leave 65.71 of a line of 100.
  const { id, first, others } = await owedTwice(['100', '100', '150'], '50')
  const moved = { ...first, dueOn: '2026-02-03' }
  // Of 200, 120 leave 40 of it.
  await refusesAndWritesNothing(id, [moved, others[0]!], 'advance_amount_too_large')
  // Of 250, they leave 52.
  const { commitment } = await reviseSchedule(person, { id, installments: [moved, others[1]!] })
  assert.deepEqual(commitment.totalAmount, eur('250.00'))
})

test('what others owe of a paid line is held against its part of the new total: what fits is accepted', async () => {
  // Of 200, 120 leave 40 of a line of 100, and would leave 32 of one of 80.
  const { id, first, others } = await owedTwice(['100', '100'], '40')
  const lower = { ...first, amount: '80' }
  await refusesAndWritesNothing(
    id,
    [lower, others[0]!, { dueOn: '2026-05-01', amount: '20' }],
    'advance_amount_too_large',
  )
  // Of 400, they leave 56 of it.
  const { commitment } = await reviseSchedule(person, {
    id,
    installments: [lower, others[0]!, { dueOn: '2026-05-01', amount: '220' }],
  })
  assert.deepEqual(commitment.totalAmount, eur('400.00'))
})

test('a revision the ledger refuses leaves the schedule and every movement as they were', async () => {
  const id = await financing()
  await confirmOccurrence(person, { id })
  await confirmOccurrence(person, { id })
  await closeAccount(person, { id: checking, closedOn: '2026-03-31' })
  const [, second, third] = await linesOf(id)
  // The first paid line goes, then the second would move after the account was closed.
  await refusesAndWritesNothing(id, [{ ...second!, dueOn: '2026-04-01' }, third!], 'account_closed')
})

test('a revision refuses what is no plan, and what it does not know', async () => {
  const id = await financing()
  const [first] = await linesOf(id)
  const line = { dueOn: '2026-05-10', amount: '10' }
  const refusals: [RefusalCode, Line[]][] = [
    ['schedule_empty', []],
    ['schedule_too_long', Array.from({ length: MAX_INSTALLMENTS + 1 }, () => line)],
    ['installment_not_found', [{ ...line, id: '00000000-0000-4000-8000-000000000000' }]],
    ['installment_repeated', [first!, { ...line, id: first!.id }]],
    ['bad_day', [{ ...line, dueOn: '2026-02-31' }]],
    ['bad_amount', [{ ...line, amount: '0' }]],
    ['bad_amount', [{ ...line, amount: '-20' }]],
    ['bad_amount', [{ ...line, amount: '0.004' }]],
    ['bad_amount', [{ ...line, amount: '10000000000' }]],
    ['invalid_input', [{ ...line, id: 'the first one' }]],
  ]
  for (const [code, installments] of refusals) await refusesAndWritesNothing(id, installments, code)
})

test('only a financing has a schedule to revise', async () => {
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const fund = await declareAsset(person.userId, { name: 'Fund' })
  const { commitment: subscription } = await createSubscription(person, {
    label: 'Streaming',
    actor: { id: shop },
    accountId: checking,
    amount: '10',
    periodUnit: 'month',
    firstDueOn: '2026-05-01',
  })
  const { commitment: plan } = await createInvestmentPlan(person, {
    label: 'Monthly fund',
    accountId: checking,
    targetAccountId: broker.id,
    asset: { id: fund.id },
    amount: '100',
    periodUnit: 'month',
    firstDueOn: '2026-05-05',
  })
  for (const { id } of [subscription, plan])
    await refusesAndWritesNothing(id, [{ dueOn: '2026-05-10', amount: '10' }], 'not_a_financing')
})

test('a plan and each of its lines are revised by their owner alone', async () => {
  const id = await financing()
  const lines = await linesOf(id)
  await refusesAndWritesNothing(id, lines, 'commitment_not_found', stranger)

  const theirs = await createAccount(stranger, { name: 'Theirs', behavior: 'payment' })
  const { commitment: other } = await createFinancing(stranger, {
    label: 'Sofa',
    actor: { name: 'Store', create: true },
    accountId: theirs.id,
    totalAmount: '300',
    installmentsTotal: 3,
    firstDueOn: '2026-05-10',
  })
  await refusesAndWritesNothing(other.id, [lines[0]!], 'installment_not_found', stranger)
  // Nor a line of another plan of their own.
  const table = await financing()
  await refusesAndWritesNothing(table, [lines[0]!], 'installment_not_found')
})

test('a plan already longer than a new one may be is still revised', async () => {
  const id = await financing()
  await db()`
    insert into commitments.financing_installment (commitment_id, position, due_on, amount)
    select ${id}, n, date '2030-01-01' + n, 1 from generate_series(4, ${MAX_INSTALLMENTS + 1}) n
  `
  const [first, ...rest] = await linesOf(id)
  const { commitment } = await reviseSchedule(person, {
    id,
    installments: [{ ...first!, amount: '1000' }, ...rest],
  })
  assert.equal(commitment.installmentsTotal, MAX_INSTALLMENTS + 1)
  assert.deepEqual(commitment.amount, eur('1000.00'))
})
