import assert from 'node:assert/strict'
import { after, beforeEach, mock, test } from 'node:test'
import { createAccount } from '@abacus/core/services/accounts'
import { declareAsset, deleteOperation, recordOperations } from '@abacus/core/services/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { catchUpCashEntries } from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

const accounts = { first: '', second: '' }

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'] as const) {
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
    accounts[id] = (await createAccount({ userId: id, name: 'Broker', behavior: 'investment' })).id
  }
})
after(async () => {
  await empty()
  await closeDb()
})

type Person = keyof typeof accounts

/** What the image in service does: it records an operation, and knows nothing of entries. */
async function recordAlone(person: Person, amount: string, day = '2026-03-02'): Promise<string> {
  const [operation] = await db()<[{ id: string }]>`
    insert into investment_operation (user_id, account_id, type, amount, operated_on)
    values (${person}, ${accounts[person]}, 'fee', ${amount}, ${day}) returning id
  `
  return operation.id
}

/** What this release does. */
async function record(person: Person, amount: number): Promise<string> {
  const fee = { accountId: accounts[person], type: 'fee' as const, amount, operatedOn: '2026-03-02' }
  const [operation] = await recordOperations(person, [fee])
  return operation?.id ?? assert.fail('nothing was recorded')
}

/** Every entry, by the operation that keeps it. */
const entries = async () => [
  ...(await db()`
    select o.id as operation, e.user_id, e.account_id, e.happened_on, e.amount
    from ledger.cash_entry e left join investment_operation o on o.cash_entry_id = e.id
    order by e.amount
  `),
]

const entryOf = (operation: string, person: Person, amount: string, happenedOn = '2026-03-02') => ({
  operation,
  userId: person,
  accountId: accounts[person],
  happenedOn,
  amount,
})

/** Waits until a connection asks for the table of operations and does not get it. */
async function someoneWaitsForOperations(mode: string): Promise<void> {
  for (;;) {
    const [{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
      select exists (
        select from pg_locks
        where relation = 'investment_operation'::regclass and mode = ${mode} and not granted
      ) as waits
    `
    if (waits) return
  }
}

test('what was recorded, corrected and deleted without its entry is caught up, once', async () => {
  const untouched = await record('first', 1)
  const corrected = await record('first', 2)
  await db()`update investment_operation set amount = 20, operated_on = '2026-03-09' where id = ${corrected}`
  const deleted = await record('second', 3)
  await db()`delete from investment_operation where id = ${deleted}`
  const recorded = await recordAlone('second', '4.40')

  assert.deepEqual(await catchUpCashEntries(), { created: 1, corrected: 1, removed: 1 })
  const caughtUp = [
    entryOf(corrected, 'first', '-20.00', '2026-03-09'),
    entryOf(recorded, 'second', '-4.40'),
    entryOf(untouched, 'first', '-1.00'),
  ]
  assert.deepEqual(await entries(), caughtUp)

  assert.deepEqual(await catchUpCashEntries(), { created: 0, corrected: 0, removed: 0 })
  assert.deepEqual(await entries(), caughtUp)
})

test('an operation of each type gets the entry of the cash it moved', async () => {
  const { id: asset } = await declareAsset('first', { name: 'House share' })
  await db()`
    insert into investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
    values ('first', ${accounts.first}, ${asset}, 'buy', 2, 100, '2026-03-02'),
           ('first', ${accounts.first}, ${asset}, 'sell', 1, 60, '2026-03-02'),
           ('first', ${accounts.first}, ${asset}, 'dividend', null, 5, '2026-03-02')
  `
  await recordAlone('first', '1')
  assert.deepEqual(await catchUpCashEntries(), { created: 4, corrected: 0, removed: 0 })
  assert.deepEqual(
    (await entries()).map(({ amount }) => amount),
    ['-100.00', '-1.00', '5.00', '60.00'],
  )
})

test('a gesture in progress is waited for, and found with its entry', { timeout: 30_000 }, async () => {
  const recorded = await recordAlone('first', '1')
  const written = Promise.withResolvers<void>()
  const kept = Promise.withResolvers<void>()

  // The writes of a gesture of this release, in a transaction left open.
  const gesture = inTransaction(async (tx) => {
    const [operation] = await tx<[{ id: string }]>`
      insert into investment_operation (user_id, account_id, type, amount, operated_on)
      values ('second', ${accounts.second}, 'fee', 2, '2026-03-02') returning id
    `
    const [entry] = await tx<[{ id: string }]>`
      insert into ledger.cash_entry (user_id, account_id, happened_on, amount)
      values ('second', ${accounts.second}, '2026-03-02', -2) returning id
    `
    await tx`update investment_operation set cash_entry_id = ${entry.id} where id = ${operation.id}`
    written.resolve()
    await kept.promise
  })
  await written.promise
  const catchUp = catchUpCashEntries()
  await someoneWaitsForOperations('ShareRowExclusiveLock')
  kept.resolve()

  await gesture
  assert.deepEqual(await catchUp, { created: 1, corrected: 0, removed: 0 })
  assert.deepEqual(
    (await entries()).map(({ operation, amount }) => [operation === recorded, amount]),
    [
      [false, '-2.00'],
      [true, '-1.00'],
    ],
  )
})

test('gestures that come during the catch-up wait for it, and keep their entries right', {
  timeout: 30_000,
}, async () => {
  const corrected = await record('first', 1)
  await db()`update investment_operation set amount = 10 where id = ${corrected}`
  const deleted = await recordAlone('first', '3')
  const held = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()

  // Holds the entry the catch-up has to correct, so that it stops halfway.
  const holder = inTransaction(async (tx) => {
    await tx`select id from ledger.cash_entry for update`
    held.resolve()
    await released.promise
  })
  await held.promise
  const catchUp = catchUpCashEntries()
  for (;;) {
    const [{ holds } = { holds: false }] = await db()<{ holds: boolean }[]>`
      select exists (
        select from pg_locks
        where relation = 'investment_operation'::regclass and mode = 'ShareRowExclusiveLock' and granted
      ) as holds
    `
    if (holds) break
  }
  const gestures = Promise.all([record('second', 2), deleteOperation('first', deleted)])
  await someoneWaitsForOperations('RowExclusiveLock')
  released.resolve()

  await holder
  assert.deepEqual(await catchUp, { created: 1, corrected: 1, removed: 0 })
  const [recorded] = await gestures
  assert.deepEqual(await entries(), [
    entryOf(corrected, 'first', '-10.00'),
    entryOf(recorded, 'second', '-2.00'),
  ])
})

test('two starts at once write each entry once', async () => {
  const operation = await recordAlone('first', '1')
  const [one, other] = await Promise.all([catchUpCashEntries(), catchUpCashEntries()])
  assert.equal(one.created + other.created, 1)
  assert.deepEqual(await entries(), [entryOf(operation, 'first', '-1.00')])
})

test('a gap that cannot be closed leaves everything as it was', async () => {
  await recordAlone('first', '1')
  // An operation on the account of someone else: no gesture allows it.
  await db()`
    insert into investment_operation (user_id, account_id, type, amount, operated_on)
    values ('second', ${accounts.first}, 'fee', 2, '2026-03-02')
  `
  await assert.rejects(catchUpCashEntries(), { code: 'account_not_found' })
  assert.deepEqual(await entries(), [])
})

test('the log names each person concerned once, and never an amount', async () => {
  await recordAlone('second', '654.32')
  await recordAlone('second', '654.33')
  await record('first', 1)
  const write = mock.method(process.stderr, 'write', () => true)
  try {
    await catchUpCashEntries()
    await catchUpCashEntries()
    assert.deepEqual(
      write.mock.calls.map(({ arguments: [line] }) => JSON.parse(String(line))),
      [{ event: 'cash_entries_caught_up', userId: 'second' }],
    )
  } finally {
    write.mock.restore()
  }
})
