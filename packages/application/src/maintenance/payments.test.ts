import assert from 'node:assert/strict'
import { after, beforeEach, mock, test } from 'node:test'
import {
  confirmNextOccurrence,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  financingSchedule,
  reviseSchedule,
} from '@abacus/core/services/commitments'
import { declareAsset } from '@abacus/core/services/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { catchUp, contextFor, createAccount, declareMovement, deleteMovement } from '../index.ts'
import { catchUpPayments } from './payments.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

beforeEach(empty)
after(async () => {
  await empty()
  await closeDb()
})

/** A person with one commitment of each kind, none of them paid yet. */
async function person(id: string) {
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
  `
  const context = await contextFor(id)
  const account = await createAccount(context, { name: 'Everyday', behavior: 'payment' })
  const broker = await createAccount(context, { name: 'Broker', behavior: 'investment' })
  const { movement: groceries } = await declareMovement(context, {
    happenedOn: '2026-01-05',
    amount: '654.32',
    sourceAccountId: account.id,
    targetActor: { name: 'Shop', create: true },
  })
  const actorId = groceries.targetActorId ?? assert.fail('an expense goes to someone')
  const asset = await declareAsset(id, { name: 'House share' })
  const monthly = { accountId: account.id, periodUnit: 'month' as const, firstDueOn: '2026-01-10' }
  const rent = await createSubscription(id, { ...monthly, label: 'Rent', actorId, amount: 900 })
  const sofa = await createFinancing(id, {
    ...monthly,
    label: 'Sofa',
    actorId,
    totalAmount: 300,
    installmentsTotal: 3,
  })
  const house = await createInvestmentPlan(id, {
    ...monthly,
    label: 'House',
    targetAccountId: broker.id,
    assetId: asset.id,
    amount: 50,
  })
  return { id, context, account, rent, sofa, house }
}

/** What the image in service leaves behind: an occurrence paid, and tied on the movement alone. */
async function paidAlone(userId: string, commitmentId: string, quantity?: number): Promise<string> {
  const { movement } = await confirmNextOccurrence(userId, commitmentId, quantity ? { quantity } : {})
  await db()`delete from commitments.payment where movement_id = ${movement.id}`
  return movement.id
}

/** Every payment, as `movement commitment`. */
const payments = async () =>
  (await db()`select movement_id, commitment_id from commitments.payment`)
    .map(({ movementId, commitmentId }) => `${movementId} ${commitmentId}`)
    .sort()

/** Waits until `count` connections to this database wait for a lock. */
async function waiting(count = 1): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<{ waits: number }[]>`
      select count(*)::int as waits from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row && row.waits >= count) return
  }
  assert.fail('nobody waited')
}

/** Runs `meanwhile` while a transaction that did `work` stays open, then lets it end. */
async function during<T>(work: Parameters<typeof inTransaction>[0], meanwhile: () => Promise<T>): Promise<T> {
  const done = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const open = inTransaction(async (tx) => {
    await work(tx)
    done.resolve()
    await released.promise
  })
  open.catch(done.reject)
  await done.promise
  try {
    return await meanwhile()
  } finally {
    released.resolve()
    await open
  }
}

test('what was paid without its payment is caught up, once, and nothing else is written', async () => {
  const { id, rent, sofa, house } = await person('first')
  const known = (await confirmNextOccurrence(id, rent.id)).movement.id
  const missing = [
    [await paidAlone(id, rent.id), rent.id],
    [await paidAlone(id, sofa.id), sofa.id],
    [await paidAlone(id, house.id, 1), house.id],
  ].map((link) => link.join(' '))

  assert.deepEqual(await catchUpPayments(), { created: 3 })
  const caughtUp = [`${known} ${rent.id}`, ...missing].sort()
  assert.deepEqual(await payments(), caughtUp)

  assert.deepEqual(await catchUpPayments(), { created: 0 })
  assert.deepEqual(await payments(), caughtUp)
})

test('two starts at once write each payment once', async () => {
  const { id, rent, sofa } = await person('first')
  const links = [
    `${await paidAlone(id, rent.id)} ${rent.id}`,
    `${await paidAlone(id, rent.id)} ${rent.id}`,
    `${await paidAlone(id, sofa.id)} ${sofa.id}`,
  ].sort()
  await Promise.all([catchUpPayments(), catchUpPayments()])
  assert.deepEqual(await payments(), links)
})

test('a start waits for the payments another one is writing, and adds none', async () => {
  const { id, rent } = await person('first')
  const movement = await paidAlone(id, rent.id)
  let late: Promise<unknown> | undefined
  await during(
    (tx) => tx`insert into commitments.payment (movement_id, commitment_id) values (${movement}, ${rent.id})`,
    async () => {
      late = catchUpPayments()
      await waiting()
    },
  )
  await late
  assert.deepEqual(await payments(), [`${movement} ${rent.id}`])
})

test('a movement being deleted when the catch-up comes is waited for, and left out', async () => {
  const { id, rent } = await person('first')
  const deleted = await paidAlone(id, rent.id)
  const kept = await paidAlone(id, rent.id)
  let catchUp: Promise<unknown> | undefined
  await during(
    (tx) => tx`delete from ledger.movement where id = ${deleted}`,
    async () => {
      catchUp = catchUpPayments()
      await waiting()
    },
  )
  assert.deepEqual(await catchUp, { created: 1 })
  assert.deepEqual(await payments(), [`${kept} ${rent.id}`])
})

test('a movement deleted during the catch-up goes with the payment just written', async () => {
  const { id, context, rent, sofa } = await person('first')
  const [first, second] = [await paidAlone(id, sofa.id), await paidAlone(id, rent.id)]
  // Holds the payment the catch-up has to write, so that it stops halfway.
  const blocked = first < second ? second : first
  const other = blocked === first ? second : first
  let catchUp: Promise<unknown> | undefined
  let deletion: Promise<unknown> | undefined
  const commitment = blocked === first ? sofa.id : rent.id
  await during(
    (tx) =>
      tx`insert into commitments.payment (movement_id, commitment_id) values (${blocked}, ${commitment})`,
    async () => {
      catchUp = catchUpPayments()
      await waiting()
      deletion = deleteMovement(context, { id: other })
      await waiting(2)
    },
  )
  await Promise.all([catchUp, deletion])
  assert.deepEqual(await payments(), [`${blocked} ${commitment}`])
})

test('a gesture that holds a commitment and deletes what paid it goes through, and so does the catch-up', async () => {
  const { id, rent, sofa } = await person('first')
  const dropped = await paidAlone(id, sofa.id)
  const kept = await paidAlone(id, rent.id)
  let catchUp: Promise<unknown> | undefined
  // As a schedule revised without a paid line: the commitment first, then the movement.
  await inTransaction(async (tx) => {
    await tx`select from commitments.commitment where id = ${sofa.id} for update`
    catchUp = catchUpPayments()
    await waiting()
    await tx`delete from ledger.movement where id = ${dropped}`
  })
  assert.deepEqual(await catchUp, { created: 1 })
  assert.deepEqual(await payments(), [`${kept} ${rent.id}`])
})

test('what is paid once the catch-up has begun is left to the next one', async () => {
  const { id, rent, sofa } = await person('first')
  const first = await paidAlone(id, rent.id)
  let catchUp: Promise<unknown> | undefined
  const late = await during(
    (tx) => tx`select from commitments.commitment where id = ${rent.id} for update`,
    async () => {
      catchUp = catchUpPayments()
      await waiting()
      return await paidAlone(id, sofa.id)
    },
  )
  assert.deepEqual(await catchUp, { created: 1 })
  assert.deepEqual(await payments(), [`${first} ${rent.id}`])
  assert.deepEqual(await catchUpPayments(), { created: 1 })
  assert.deepEqual(await payments(), [`${first} ${rent.id}`, `${late} ${sofa.id}`].sort())
})

test('gestures and catch-ups running together lose no payment and invent none', {
  timeout: 60_000,
}, async () => {
  const { id, context, rent, sofa } = await person('first')
  const [line] = await financingSchedule(id, sofa.id)
  for (let round = 0; round < 10; round++) {
    const old = [await paidAlone(id, rent.id), await paidAlone(id, rent.id), await paidAlone(id, sofa.id)]
    const schedule = await financingSchedule(id, sofa.id)
    await Promise.all([
      catchUpPayments(),
      confirmNextOccurrence(id, rent.id),
      deleteMovement(context, { id: old[0] as string }),
      // The paid line goes with its movement, and another takes its place.
      reviseSchedule(id, sofa.id, [
        ...schedule
          .filter(({ movementId }) => !movementId)
          .map(({ id: kept, dueOn, amount }) => ({ id: kept, dueOn, amount: Number(amount) })),
        { dueOn: line?.dueOn ?? '2026-01-10', amount: 100 },
      ]),
      catchUpPayments(),
    ])
    const tied = (await db()`select id, commitment_id from ledger.movement where commitment_id is not null`)
      .map(({ id: movement, commitmentId }) => `${movement} ${commitmentId}`)
      .sort()
    await catchUpPayments()
    assert.deepEqual(await payments(), tied)
  }
})

test('a payment that cannot be recorded leaves everything as it was', async () => {
  const first = await person('first')
  const second = await person('second')
  await paidAlone(first.id, first.rent.id)
  // A movement that paid the commitment of someone else: no gesture allows it.
  await db()`
    update ledger.movement set commitment_id = ${first.rent.id} where user_id = ${second.id} and commitment_id is null
  `
  await assert.rejects(catchUp(), { code: 'commitment_not_found' })
  assert.deepEqual(await payments(), [])
})

/** The lines the log writes meanwhile. */
async function logged(work: () => Promise<unknown>): Promise<unknown[]> {
  const write = mock.method(process.stderr, 'write', () => true)
  try {
    await work()
    return write.mock.calls.map(({ arguments: [line] }) => JSON.parse(String(line)))
  } finally {
    write.mock.restore()
  }
}

test('the log names each person concerned once, and never an amount', async () => {
  const first = await person('first')
  const second = await person('second')
  await confirmNextOccurrence(first.id, first.rent.id)
  await paidAlone(second.id, second.rent.id)
  await paidAlone(second.id, second.sofa.id)
  const lines = await logged(async () => {
    await catchUpPayments()
    await catchUpPayments()
  })
  assert.deepEqual(lines, [{ event: 'payments_caught_up', userId: 'second' }])
})

test('a start catches up the entries of the operations, then the payments', async () => {
  const { id, rent } = await person('first')
  await paidAlone(id, rent.id)
  await db()`
    insert into investment_operation (user_id, account_id, type, amount, operated_on)
    select user_id, id, 'fee', 2, '2026-03-02' from ledger.account where user_id = ${id} and name = 'Broker'
  `
  assert.deepEqual(await logged(catchUp), [
    { event: 'cash_entries_caught_up', userId: 'first' },
    { event: 'payments_caught_up', userId: 'first' },
  ])
  assert.equal((await payments()).length, 1)
})
