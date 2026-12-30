import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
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
  deleteMovement,
  financingSchedule,
  movements,
  Refusal,
  reviseSchedule,
} from '../index.ts'

/*
 * A movement that paid a line of a financing, and the schedule it belongs to,
 * changed at the same time from both sides: each waits for the other to end,
 * and neither is cancelled for the other to go on.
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
async function paidOnce() {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const { commitment } = await createFinancing(person, {
    label: 'Sofa',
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

/** Waits until a connection to this database waits for a lock. */
async function waiting(): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<{ waits: number }[]>`
      select count(*)::int as waits from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row?.waits) return
  }
  assert.fail('nobody waited')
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

/** Turns what paid the line into money the shop gave back, and says it pays back a new expense. */
async function takeAsRefund(id: string, checking: string) {
  const { movement: paid } = await correctMovement(person, {
    id,
    sourceAccountId: null,
    sourceActor: { name: 'Shop', create: false },
    targetAccountId: checking,
    targetActor: null,
  })
  const { movement: expense } = await declareMovement(person, {
    happenedOn: '2026-01-20',
    amount: '100',
    sourceAccountId: checking,
    targetActor: { name: 'Store', create: true },
  })
  return () => correctMovement(person, { id: expense.id, refundedBy: [paid.id] })
}

for (const [what, prepare] of [
  ['corrected', async (id: string) => () => correctMovement(person, { id, amount: '80' })],
  ['deleted', async (id: string) => () => deleteMovement(person, { id })],
  ['taken as the refund of an expense', takeAsRefund],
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

test('a movement whose line a revision drops meanwhile is not found by its correction', async () => {
  const { id, movement, lines } = await paidOnce()
  const [, ...due] = await lines()
  const [revision, correction] = await Promise.allSettled([
    reviseSchedule(person, { id, installments: due }),
    correctMovement(person, { id: movement, amount: '80' }),
  ])
  assert.equal(revision.status, 'fulfilled')
  if (correction.status === 'rejected')
    assert.ok(
      correction.reason instanceof Refusal && correction.reason.code === 'movement_not_found',
      String(correction.reason),
    )
  assert.deepEqual((await movements(person, {})).movements, [])
  assert.equal((await lines()).length, 2)
})
