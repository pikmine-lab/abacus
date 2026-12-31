import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { correctMovement as correctMovementOfCore } from '@abacus/core/services/movements'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  confirmOccurrence,
  contextFor,
  correctMovement,
  createAccount,
  createFinancing,
  declareMovement,
  deleteBalanceCheck,
  deleteMovement,
  financingSchedule,
  movements,
  Refusal,
  recordBalanceCheck,
  removeShare,
  reviseSchedule,
  settleCheckGap,
} from '../index.ts'

/*
 * A movement that paid a line of a financing, and the schedule it belongs to,
 * changed at the same time from both sides: each waits for the other to end,
 * and neither is cancelled for the other to go on. Each gesture is held at a
 * point where taking its locks in another order would cancel one of the two.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
})
after(async () => {
  await empty()
  await closeDb()
})

/** A financing of three lines of 100, the first one paid. */
async function paidOnce(name = 'Sofa') {
  const checking = await createAccount(person, { name: `Account of ${name}`, behavior: 'payment' })
  const { commitment } = await createFinancing(person, {
    label: name,
    actor: { name: 'Shop', create: true },
    accountId: checking.id,
    totalAmount: '300',
    installmentsTotal: 3,
    firstDueOn: '2026-02-01',
  })
  const { movement } = await confirmOccurrence(person, { id: commitment.id })
  const lines = async () =>
    (await financingSchedule(person, { id: commitment.id })).installments.map(({ id, dueOn, amount }) => ({
      id,
      dueOn,
      amount: amount.amount,
    }))
  return { id: commitment.id, movement: movement.id, checking: checking.id, lines }
}
type Paid = Awaited<ReturnType<typeof paidOnce>>
type Line = Awaited<ReturnType<Paid['lines']>>[number]

/** Waits until that many connections to this database wait for a lock. */
async function waiting(wanted = 1): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<{ waits: number }[]>`
      select count(*)::int as waits from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row!.waits >= wanted) return
  }
  assert.fail(`fewer than ${wanted} waited`)
}

test('a correction and a revision of the same financing at once both go through, twenty times in a row', async () => {
  const { id, movement, lines } = await paidOnce()
  for (let round = 1; round <= 20; round++) {
    const [first, ...due] = await lines()
    const installments = [{ ...first!, amount: String(100 + round) }, ...due]
    await Promise.all([
      reviseSchedule(person, { id, installments }),
      correctMovement(person, { id: movement, amount: String(200 + round) }),
    ])
    // Whichever came last, the line says what the movement says.
    const [line] = await lines()
    const [paid] = (await movements(person, {})).movements
    assert.equal(line?.amount, paid?.amount.amount)
    assert.ok([`${100 + round}.00`, `${200 + round}.00`].includes(line?.amount ?? ''), String(line?.amount))
  }
})

/** Turns what paid the line into money the shop gave back. */
async function asIncome(id: string, checking: string, from = 'Shop'): Promise<string> {
  await correctMovement(person, {
    id,
    sourceAccountId: null,
    sourceActor: { name: from, create: true },
    targetAccountId: checking,
    targetActor: null,
  })
  return id
}

const anExpense = async (checking: string) => {
  const { movement } = await declareMovement(person, {
    happenedOn: '2026-01-20',
    amount: '100',
    sourceAccountId: checking,
    targetActor: { name: 'Store', create: true },
  })
  return movement.id
}

/** Says that what paid the line, turned into an income, pays back a new expense. */
async function takeAsRefund(id: string, checking: string) {
  const paid = await asIncome(id, checking)
  const expense = await anExpense(checking)
  return () => correctMovement(person, { id: expense, refundedBy: [paid] })
}

/** Says that it pays that expense back no more. */
async function letGoAsRefund(id: string, checking: string) {
  await (await takeAsRefund(id, checking))()
  return () => correctMovementOfCore('first', id, { refundsMovementId: null })
}

for (const [what, prepare] of [
  ['corrected', async (id: string) => () => correctMovement(person, { id, amount: '80' })],
  ['deleted', async (id: string) => () => deleteMovement(person, { id })],
  ['taken as the refund of an expense', takeAsRefund],
  ['let go as the refund of an expense', letGoAsRefund],
] as const)
  test(`a movement ${what} waits for whoever holds the commitment it paid, holding nothing itself`, async () => {
    const { id, movement, checking } = await paidOnce()
    const gesture = await prepare(movement, checking)
    let late: Promise<unknown> | undefined
    // As a revision does: the commitment first, then its lines, then the movement.
    await inTransaction(async (tx) => {
      await tx`select from commitments.commitment where id = ${id} for update`
      late = gesture()
      late.catch(() => {})
      await waiting()
      await tx`select from commitments.financing_installment where commitment_id = ${id} for update nowait`
      await tx`select from ledger.movement where id = ${movement} for update nowait`
    })
    await late
  })

/** What a friend gives back of a movement: said when it is declared, or on an income declared before. */
const refundOf = {
  declared: async (id: string, checking: string) => () => declareMovement(person, refund(checking, id)),
  corrected: async (id: string, checking: string) => {
    const { movement } = await declareMovement(person, refund(checking))
    return () => correctMovement(person, { id: movement.id, refundsMovementId: id })
  },
}
const refund = (checking: string, refundsMovementId?: string) => ({
  happenedOn: '2026-02-03',
  amount: '40',
  sourceActor: { name: 'Friend', create: true },
  targetAccountId: checking,
  refundsMovementId,
})

for (const [how, prepare] of Object.entries(refundOf))
  test(`a refund ${how} for a movement that paid a line waits for whoever deletes it, holding nothing itself`, async () => {
    const { id, movement, checking } = await paidOnce()
    const gesture = await prepare(movement, checking)
    let late: Promise<unknown> | undefined
    // As its deletion does: the commitment, then the movement, then its line.
    await inTransaction(async (tx) => {
      await tx`select from commitments.commitment where id = ${id} for update`
      await tx`select from ledger.movement where id = ${movement} for update`
      late = gesture()
      late.catch(() => {})
      await waiting()
      await tx`select from commitments.financing_installment where commitment_id = ${id} for update nowait`
    })
    await late
  })

test('an expense declared with what paid it back holds the commitments of those incomes by ascending id', async () => {
  const [low, high] = [await paidOnce(), await paidOnce('Bike')].toSorted((a, b) => (a.id < b.id ? -1 : 1))
  // From two people: each owes one share of the expense. Named in the other order than the commitments.
  const incomes = [
    await asIncome(high!.movement, high!.checking, 'Friend'),
    await asIncome(low!.movement, low!.checking, 'Brother'),
  ]
  let late: Promise<unknown> | undefined
  await inTransaction(async (tx) => {
    await tx`select from commitments.commitment where id = ${low!.id} for update`
    late = declareMovement(person, {
      happenedOn: '2026-01-20',
      amount: '200',
      sourceAccountId: low!.checking,
      targetActor: { name: 'Store', create: true },
      refundedBy: incomes,
    })
    late.catch(() => {})
    await waiting()
    await tx`select from commitments.commitment where id = ${high!.id} for update nowait`
  })
  await late
})

test('a share being removed waits for whoever corrects what paid it back, without holding it', async () => {
  const { movement, checking } = await paidOnce()
  const { movement: income } = await declareMovement(person, refund(checking, movement))
  const share = income.refundsShareId as string
  let late: Promise<unknown> | undefined
  // As the correction of the income does: the income, then the share it pays back.
  await inTransaction(async (tx) => {
    await tx`select from ledger.movement where id = ${income.id} for no key update`
    late = removeShare(person, { id: share })
    late.catch(() => {})
    await waiting()
    await tx`select from advance_share where id = ${share} for update nowait`
  })
  assert.deepEqual(await late, { becameIncomes: [income.id] })
})

test('a movement whose line a revision drops meanwhile is not found by its correction', async () => {
  const { id, movement, lines } = await paidOnce()
  const [, ...due] = await lines()
  let revision: Promise<unknown> | undefined
  let correction: Promise<unknown> | undefined
  // Both started, in that order: the revision holds the commitment and waits
  // for the movement, the correction waits for the commitment.
  await inTransaction(async (tx) => {
    await tx`select from ledger.movement where id = ${movement} for update`
    revision = reviseSchedule(person, { id, installments: due })
    revision.catch(() => {})
    await waiting(1)
    correction = correctMovement(person, { id: movement, amount: '80' })
    correction.catch(() => {})
    await waiting(2)
  })
  await revision
  await assert.rejects(
    correction!,
    (refused) => refused instanceof Refusal && refused.code === 'movement_not_found',
  )
  assert.deepEqual((await movements(person, {})).movements, [])
  assert.equal((await lines()).length, 2)
})

for (const [how, gone] of Object.entries({
  deleted: ({ movement }: Paid) => deleteMovement(person, { id: movement }),
  'dropped by a revision': async ({ id, lines }: Paid) =>
    reviseSchedule(person, { id, installments: (await lines()).slice(1) }),
}))
  test(`a movement being ${how} leaves its payment alone while the catch-up holds it`, async () => {
    const paid = await paidOnce()
    let late: Promise<unknown> | undefined
    // As the catch-up of the payments does: the movement first, then its payment.
    await inTransaction(async (tx) => {
      await tx`select from ledger.movement where id = ${paid.movement} for key share`
      late = gone(paid)
      late.catch(() => {})
      await waiting()
      await tx`
        insert into commitments.payment (movement_id, commitment_id) values (${paid.movement}, ${paid.id})
        on conflict (movement_id) do nothing
      `
    })
    await late
    assert.deepEqual((await movements(person, {})).movements, [])
  })

for (const [how, revised] of Object.entries({
  drops: (lines: Line[]) => lines.slice(2),
  corrects: (lines: Line[]) => lines.map((line) => ({ ...line, amount: '90' })),
}))
  test(`a revision that ${how} several paid lines takes their movements by ascending id`, async () => {
    const { id, lines } = await paidOnce()
    await confirmOccurrence(person, { id })
    const paid = async () =>
      (await financingSchedule(person, { id })).installments.flatMap(({ movementId }) => movementId ?? [])
    const [low, high] = (await paid()).toSorted()
    const [first, second, last] = await lines()
    // The contract in the other order than the ids.
    if ((await paid())[0] === low)
      await reviseSchedule(person, { id, installments: [second!, first!, last!] })
    assert.deepEqual(await paid(), [high, low])

    const installments = revised(await lines())
    let late: Promise<unknown> | undefined
    await inTransaction(async (tx) => {
      await tx`select from ledger.movement where id = ${low!} for no key update`
      late = reviseSchedule(person, { id, installments })
      late.catch(() => {})
      await waiting()
      await tx`select from ledger.movement where id = ${high!} for no key update nowait`
    })
    await late
  })

test('a balance check being deleted waits for whoever holds it, without holding its adjustment', async () => {
  const { checking } = await paidOnce()
  const check = await recordBalanceCheck(person, {
    accountId: checking,
    checkedOn: '2026-02-10',
    declaredBalance: '-90',
  })
  await settleCheckGap(person, { checkId: check.id, actor: { name: 'Unknown', create: true } })
  let late: Promise<unknown> | undefined
  // As its correction does: the check first, then the movement that settles it.
  await inTransaction(async (tx) => {
    await tx`select from ledger.balance_check where id = ${check.id} for update`
    late = deleteBalanceCheck(person, { id: check.id })
    late.catch(() => {})
    await waiting()
    await tx`select from ledger.movement where balance_check_id = ${check.id} for update nowait`
  })
  await late
})
