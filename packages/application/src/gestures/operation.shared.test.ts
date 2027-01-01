import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { correctOperation, type OperationSaid, recordOperations } from '@abacus/investments'
import { closeDb, db, type Executor, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { type Context, contextFor, createAccount } from '../index.ts'
import { settleCash } from './operation.shared.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let fee: OperationSaid

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  fee = {
    accountId: broker.id,
    type: 'fee',
    amount: '5',
    operatedOn: '2026-05-01' as OperationSaid['operatedOn'],
  }
})
after(async () => {
  await empty()
  await closeDb()
})

/** What each operation moved in the ledger, in the order they were recorded. */
const moved = async () =>
  (
    await db()`
      select o.amount, e.amount as moved, e.happened_on
      from investments.investment_operation o left join ledger.cash_entry e on e.id = o.cash_entry_id
      order by o.created_at
    `
  ).map((row) => [row.amount, row.moved, row.happenedOn])

const record = async (tx: Executor, ...amounts: string[]) => {
  const { operations, cash } = await recordOperations(
    tx,
    person.userId,
    amounts.map((amount) => ({ ...fee, amount })),
  )
  await settleCash(tx, person.userId, cash)
  return operations
}

test('the money of each operation goes to the ledger, and is corrected there with it', async () => {
  const [, second] = await inTransaction((tx) => record(tx, '1', '2', '3'))
  assert.deepEqual(await moved(), [
    ['1.00', '-1.00', '2026-05-01'],
    ['2.00', '-2.00', '2026-05-01'],
    ['3.00', '-3.00', '2026-05-01'],
  ])

  await inTransaction(async (tx) => {
    const { cash } = await correctOperation(tx, person.userId, second!.id, { amount: '20' })
    await settleCash(tx, person.userId, [cash!])
    await record(tx, '4')
  })
  assert.deepEqual(
    (await moved()).map(([amount, entry]) => [amount, entry]),
    [
      ['1.00', '-1.00'],
      ['20.00', '-20.00'],
      ['3.00', '-3.00'],
      ['4.00', '-4.00'],
    ],
  )
  const [{ entries } = {}] = await db()`select count(*)::int as entries from ledger.cash_entry`
  assert.equal(entries, 4)
  await settleCash(db(), person.userId, [])
})
