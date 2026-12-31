import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate, Rate } from '@abacus/kernel'
import * as ledger from '@abacus/ledger'
import { closeDb, db, inTransaction, Refusal } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  commitmentsPaidBy,
  financingPaidBy,
  holdPaidBy,
  occurrencesOf,
  realignInstallment,
  recordPayment,
  releaseMovement,
} from './payments.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'payments-owner'
const STRANGER = 'payments-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`
const CHECKING = id(1)
const SHOP = id(2)
const DEFERRED = id(3)
const RENT = id(11)
const SOFA = id(12)
const TRIP = id(13)
const PAID = id(21)
const GROCERIES = id(22)

const day = (text: string) => text as CalendarDate
const TODAY = day('2026-03-15')

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}

/** A rent, a sofa and a trip in dollars, each of the last two in three lines, the first line of the sofa paid. */
beforeEach(async () => {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values ('${CHECKING}', '${OWNER}', 'Everyday', 'payment');
      insert into ledger.actor (id, user_id, name) values ('${SHOP}', '${OWNER}', 'Shop');
      insert into ledger.card (id, user_id, name, account_id, expiry_month, debit_mode,
                               statement_day, statement_shift, debit_day, debit_shift)
      values ('${DEFERRED}', '${OWNER}', 'Blue', '${CHECKING}', '2028-04-01', 'deferred', 25, 'none', 5, 'none');

      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit, next_due_on)
      values ('${RENT}', '${OWNER}', 'subscription', 'Rent', '${SHOP}', '${CHECKING}', 900, 'month', '2026-04-01');
      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, currency, period_unit,
                                          next_due_on, installments_total, total_amount)
      values ('${SOFA}', '${OWNER}', 'financing', 'Sofa', '${SHOP}', '${CHECKING}', 110, 'EUR', 'month', '2026-02-10', 3, 330),
             ('${TRIP}', '${OWNER}', 'financing', 'Trip', '${SHOP}', '${CHECKING}', 50, 'USD', 'month', '2026-02-10', 1, 50);

      insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
      values ('${PAID}', '${OWNER}', '2026-01-10', 100, '${CHECKING}', '${SHOP}'),
             ('${GROCERIES}', '${OWNER}', '2026-01-11', 30, '${CHECKING}', '${SHOP}');
      insert into commitments.payment (movement_id, commitment_id) values ('${PAID}', '${SOFA}');
      insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id)
      values ('${SOFA}', 1, '2026-01-10', 100, '${PAID}'), ('${SOFA}', 2, '2026-02-10', 110, null),
             ('${SOFA}', 3, '2026-03-10', 120, null);
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

const payments = async () => [
  ...(await db()`select movement_id, commitment_id from commitments.payment order by movement_id`),
]
const lines = async (commitmentId: string) =>
  (
    await db()`
      select due_on, amount, movement_id from commitments.financing_installment
      where commitment_id = ${commitmentId} order by position
    `
  ).map(({ dueOn, amount, movementId }) => [dueOn, amount, movementId])
const plan = async (commitmentId: string) => {
  const [row] = await db()`
    select next_due_on, amount, total_amount from commitments.commitment where id = ${commitmentId}
  `
  return [row?.nextDueOn, row?.amount, row?.totalAmount]
}

const SOFA_PAID = [
  ['2026-01-10', '100.00', PAID],
  ['2026-02-10', '110.00', null],
  ['2026-03-10', '120.00', null],
]

test('the commitment a movement paid is kept once, however often it is said', async () => {
  await recordPayment(db(), OWNER, RENT, GROCERIES)
  await recordPayment(db(), OWNER, RENT, GROCERIES)
  assert.deepEqual(await payments(), [
    { movementId: PAID, commitmentId: SOFA },
    { movementId: GROCERIES, commitmentId: RENT },
  ])
})

test('a payment of a commitment of someone else, or of none, is refused', async () => {
  const notFound = (error: unknown) => error instanceof Refusal && error.code === 'commitment_not_found'
  await assert.rejects(recordPayment(db(), STRANGER, RENT, GROCERIES), notFound)
  await assert.rejects(recordPayment(db(), OWNER, id(99), GROCERIES), notFound)
  assert.equal((await payments()).length, 1)
})

test('a movement released leaves its installment due and its commitment, before the ledger deletes it', async () => {
  await inTransaction(async (tx) => {
    await releaseMovement(tx, OWNER, PAID)
    const [link] = await tx`select from commitments.payment where movement_id = ${PAID}`
    assert.equal(link, undefined)
    await ledger.deleteMovement(tx, OWNER, PAID)
  })
  assert.deepEqual(await lines(SOFA), [['2026-01-10', '100.00', null], ...SOFA_PAID.slice(1)])
  assert.deepEqual(await plan(SOFA), ['2026-01-10', '100.00', '330.00'])
})

test('a movement whose link was never written here frees its installment all the same', async () => {
  await db()`delete from commitments.payment`
  await releaseMovement(db(), OWNER, PAID)
  assert.equal((await lines(SOFA))[0]?.[2], null)
  assert.deepEqual(await plan(SOFA), ['2026-01-10', '100.00', '330.00'])
})

test('releasing what paid a subscription, or nothing, changes no schedule', async () => {
  await recordPayment(db(), OWNER, RENT, GROCERIES)
  await releaseMovement(db(), OWNER, GROCERIES)
  await releaseMovement(db(), OWNER, GROCERIES)
  assert.deepEqual(await payments(), [{ movementId: PAID, commitmentId: SOFA }])
  assert.deepEqual(await plan(RENT), ['2026-04-01', '900.00', null])
  assert.deepEqual(await lines(SOFA), SOFA_PAID)
})

test('nobody releases, realigns or holds what someone else paid', async () => {
  const [paid] = await ledger.getMovements(db(), OWNER, [PAID])
  assert.ok(paid)
  await releaseMovement(db(), STRANGER, PAID)
  await realignInstallment(db(), STRANGER, { ...paid, amount: '1.00' })
  assert.deepEqual(await lines(SOFA), SOFA_PAID)
  assert.equal((await payments()).length, 1)

  await inTransaction(async (tx) => {
    await holdPaidBy(tx, STRANGER, [PAID], TODAY)
    assert.deepEqual(await free(), [RENT, SOFA, TRIP])
  })
})

/** Corrects the movement that paid the sofa as the ledger does, then says so to its schedule. */
const corrected = (edit: ledger.MovementEdit) =>
  inTransaction(async (tx) => {
    await realignInstallment(tx, OWNER, await ledger.correctMovement(tx, OWNER, PAID, edit))
  })

test('a paid installment says what its movement says once corrected', async () => {
  await corrected({ amount: '95.5', happenedOn: day('2026-01-12') })
  assert.deepEqual(await lines(SOFA), [['2026-01-12', '95.50', PAID], ...SOFA_PAID.slice(1)])
  assert.deepEqual(await plan(SOFA), ['2026-02-10', '110.00', '325.50'])
})

test('a correction that changes neither the amount nor the day writes nothing', async () => {
  await db()`update commitments.commitment set updated_at = '2026-01-01' where id = ${SOFA}`
  await corrected({ note: 'first line' })
  const [row] = await db()`
    select updated_at = '2026-01-01' as untouched from commitments.commitment where id = ${SOFA}
  `
  assert.deepEqual(row, { untouched: true })
})

test('paid with a deferred card, an installment keeps the day of the purchase', async () => {
  await corrected({ cardId: DEFERRED, happenedOn: day('2026-01-14') })
  const [movement] = await ledger.getMovements(db(), OWNER, [PAID])
  assert.notEqual(movement?.happenedOn, '2026-01-14')
  assert.equal((await lines(SOFA))[0]?.[0], '2026-01-14')
})

test('a schedule follows its movement in its own currency, and never in another', async () => {
  const rate = (): Rate => assert.fail('the bank said the euros')
  const inDollars = await inTransaction((tx) =>
    ledger.declareMovement(
      tx,
      OWNER,
      {
        happenedOn: day('2026-02-10'),
        amount: '50',
        currency: 'USD',
        eurAmount: '45',
        sourceAccountId: CHECKING,
        targetActorId: SHOP,
      },
      rate,
    ),
  )
  await db()`
    insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id)
    values (${TRIP}, 1, '2026-02-10', 50, ${inDollars.id})
  `
  const says = (edit: ledger.MovementEdit) =>
    inTransaction(async (tx) =>
      realignInstallment(tx, OWNER, await ledger.correctMovement(tx, OWNER, inDollars.id, edit, rate)),
    )

  await says({ amount: '60', currency: 'USD', eurAmount: '54' })
  assert.deepEqual(await lines(TRIP), [['2026-02-10', '60.00', inDollars.id]])
  await says({ amount: '70', currency: 'EUR', happenedOn: day('2026-02-20') })
  assert.deepEqual(await lines(TRIP), [['2026-02-10', '60.00', inDollars.id]])
})

/** The commitments nobody holds. */
const free = async () =>
  (await db()`select id from commitments.commitment order by id for update skip locked`).map((row) => row.id)

/** Waits until a connection to this database waits for a row someone holds. */
async function someoneWaits(): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
      select exists (
        select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
      ) as waits
    `
    if (waits) return
  }
  assert.fail('nobody waited')
}

test('a movement names the financing it paid an installment of, and only that', async () => {
  const [paid] = await db()`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id)
    values (${OWNER}, '2026-03-01', 900, ${CHECKING}, ${SHOP}) returning id
  `
  await recordPayment(db(), OWNER, RENT, paid!.id)

  const sofa = await financingPaidBy(db(), OWNER, PAID, TODAY)
  assert.deepEqual([sofa?.id, sofa?.totalAmount], [SOFA, '330.00'])
  assert.equal(await financingPaidBy(db(), OWNER, paid!.id, TODAY), null)
  assert.equal(await financingPaidBy(db(), OWNER, GROCERIES, TODAY), null)
  assert.equal(await financingPaidBy(db(), STRANGER, PAID, TODAY), null)
})

test('a commitment names every movement that paid it, with its place in the contract when it has one', async () => {
  // The third line paid before the second, and the rent twice.
  const [second, third, january, february] = [id(31), id(32), id(33), id(34)]
  for (const [movementId, commitmentId] of [
    [second, SOFA],
    [third, SOFA],
    [january, RENT],
    [february, RENT],
  ] as const) {
    await db()`
      insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
      values (${movementId}, ${OWNER}, '2026-02-01', 10, ${CHECKING}, ${SHOP})
    `
    await recordPayment(db(), OWNER, commitmentId, movementId)
  }
  const pays = (position: number, movementId: string) => db()`
    update commitments.financing_installment set movement_id = ${movementId}
    where commitment_id = ${SOFA} and position = ${position}
  `
  await pays(3, third)
  await db()`update commitments.commitment set cancelled_on = '2026-03-02' where id = ${RENT}`

  const read = await occurrencesOf(db(), OWNER, [SOFA, RENT, TRIP, id(99)])
  assert.deepEqual([...read.keys()].toSorted(), [RENT, SOFA, TRIP])
  assert.deepEqual(read.get(RENT), {
    id: RENT,
    kind: 'subscription',
    direction: 'outgoing',
    totalAmount: null,
    endedOn: '2026-03-02',
    occurrences: [
      { movementId: january, position: null },
      { movementId: february, position: null },
    ],
  })
  assert.deepEqual(read.get(SOFA), {
    id: SOFA,
    kind: 'financing',
    direction: 'outgoing',
    totalAmount: '330.00',
    endedOn: null,
    occurrences: [
      { movementId: PAID, position: 1 },
      { movementId: third, position: 3 },
      // It pays the sofa, and settles no line of its schedule yet.
      { movementId: second, position: null },
    ],
  })
  assert.deepEqual(read.get(TRIP)?.occurrences, [])

  // Paid off: it ends on the last day of its schedule, whichever line was paid last.
  await pays(2, second)
  assert.equal((await occurrencesOf(db(), OWNER, [SOFA])).get(SOFA)?.endedOn, '2026-03-10')
  assert.equal((await occurrencesOf(db(), STRANGER, [SOFA, RENT])).size, 0)
  assert.equal((await occurrencesOf(db(), OWNER, [])).size, 0)
})

/** What `run` sends to the database, the driver's own type lookup aside. */
async function queriesOf(run: () => Promise<unknown>): Promise<number> {
  const { options } = db()
  const { debug } = options
  let sent = 0
  options.debug = (_connection, query) => {
    if (!query.includes('pg_catalog.pg_type')) sent += 1
  }
  try {
    await run()
    return sent
  } finally {
    options.debug = debug
  }
}

test('what paid the commitments is read in two queries, for one of them as for all', async () => {
  await recordPayment(db(), OWNER, RENT, GROCERIES)
  assert.equal(await queriesOf(() => occurrencesOf(db(), OWNER, [SOFA])), 2)
  assert.equal(await queriesOf(() => occurrencesOf(db(), OWNER, [SOFA, RENT, TRIP])), 2)
})

test('movements name the commitment each paid, those that paid none or are someone else’s left out', async () => {
  await db()`
    insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_actor_id)
    values (${id(31)}, ${OWNER}, '2026-03-01', 900, ${CHECKING}, ${SHOP})
  `
  await recordPayment(db(), OWNER, RENT, id(31))

  assert.deepEqual(
    await commitmentsPaidBy(db(), OWNER, [GROCERIES, id(31), PAID, id(99)]),
    new Map([
      [id(31), RENT],
      [PAID, SOFA],
    ]),
  )
  assert.deepEqual(await commitmentsPaidBy(db(), OWNER, []), new Map())
  assert.deepEqual(await commitmentsPaidBy(db(), STRANGER, [PAID, id(31)]), new Map())
})

test('what movements paid is read in one query, for one of them as for all, and holds nothing', async () => {
  await recordPayment(db(), OWNER, RENT, GROCERIES)
  assert.equal(await queriesOf(() => commitmentsPaidBy(db(), OWNER, [PAID])), 1)
  assert.equal(await queriesOf(() => commitmentsPaidBy(db(), OWNER, [PAID, GROCERIES])), 1)
  await inTransaction(async (tx) => {
    await commitmentsPaidBy(tx, OWNER, [PAID, GROCERIES])
    assert.deepEqual(await free(), [RENT, SOFA, TRIP])
  })
})

test('the installment a movement paid is held once its financing is named', async () => {
  await inTransaction(async (tx) => {
    await financingPaidBy(tx, OWNER, PAID, TODAY)
    const free = await db()`
      select position from commitments.financing_installment where commitment_id = ${SOFA}
      order by position for update skip locked
    `
    assert.deepEqual(
      free.map((line) => line.position),
      [2, 3],
    )
  })
})

test('the commitments some movements paid are held, and no other', async () => {
  await inTransaction(async (tx) => {
    await holdPaidBy(tx, OWNER, [], TODAY)
    await holdPaidBy(tx, OWNER, [GROCERIES], TODAY)
    assert.deepEqual(await free(), [RENT, SOFA, TRIP])
    await holdPaidBy(tx, OWNER, [GROCERIES, PAID], TODAY)
    assert.deepEqual(await free(), [RENT, TRIP])
  })
})

test('a commitment the gesture names is held with those the movements paid, unless it is not theirs', async () => {
  await inTransaction(async (tx) => {
    await holdPaidBy(tx, STRANGER, [], TODAY, [RENT])
    await holdPaidBy(tx, OWNER, [], TODAY, [undefined, null, id(999)])
    assert.deepEqual(await free(), [RENT, SOFA, TRIP])
    await holdPaidBy(tx, OWNER, [PAID], TODAY, [RENT])
    assert.deepEqual(await free(), [TRIP])
  })
})

test('several commitments are held by ascending id, whatever the order of the movements', async () => {
  await recordPayment(db(), OWNER, RENT, GROCERIES)
  const held = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const holder = inTransaction(async (tx) => {
    await tx`select from commitments.commitment where id = ${RENT} for update`
    held.resolve()
    await released.promise
  })
  await held.promise
  const both = inTransaction((tx) => holdPaidBy(tx, OWNER, [PAID, GROCERIES], TODAY, [TRIP]))
  try {
    await someoneWaits()
    // The first one is not free: the others are not taken meanwhile.
    assert.deepEqual(await free(), [SOFA, TRIP])
  } finally {
    released.resolve()
    await Promise.all([holder, both])
  }
})
