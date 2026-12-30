import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import { DomainError } from '../src/domain/errors.ts'
import { createAccount } from '../src/services/accounts.ts'
import { confirmNextOccurrence, createInvestmentPlan } from '../src/services/commitments.ts'
import {
  correctOperation,
  declareAsset,
  deleteOperation,
  type RecordOperationInput,
  recordOperations,
} from '../src/services/investments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

// Each operation keeps, in the ledger, the entry of the cash it moved.

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

async function setup() {
  const user = await seedUser()
  const broker = await createAccount({ userId: user, name: 'Broker', behavior: 'investment' })
  const other = await createAccount({ userId: user, name: 'Other broker', behavior: 'investment' })
  const asset = await declareAsset(user, { name: 'House share' })
  const record = async (input: Partial<RecordOperationInput>) => {
    const [operation] = await recordOperations(user, [
      {
        accountId: broker.id,
        assetId: asset.id,
        type: 'buy',
        quantity: 10,
        amount: 1000,
        operatedOn: '2026-03-02',
        ...input,
      },
    ])
    return operation!
  }
  return { user, broker, other, asset, record }
}

/** Every entry, with the operation that keeps it; one that no operation keeps shows a null. */
const entries = async () => [
  ...(await db()`
    select o.id as operation, e.user_id, e.account_id, e.happened_on, e.amount
    from ledger.cash_entry e left join investment_operation o on o.cash_entry_id = e.id
    order by e.happened_on, e.amount
  `),
]

/** What an operation recorded by the image in service before the ledger looks like. */
const forgetEntry = async (operation: string) => {
  await db()`update investment_operation set cash_entry_id = null where id = ${operation}`
  await db()`delete from ledger.cash_entry where id not in (
    select cash_entry_id from investment_operation where cash_entry_id is not null
  )`
}

const refused = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code

test('a purchase and a fee take cash out of the account, a sale and a dividend put some in', async () => {
  const { user, broker, record } = await setup()
  const purchase = await record({ operatedOn: '2026-03-02' })
  const sale = await record({ operatedOn: '2026-03-03', type: 'sell', quantity: 1, amount: 120.5 })
  const dividend = await record({
    operatedOn: '2026-03-04',
    type: 'dividend',
    quantity: undefined,
    amount: 7.89,
  })
  const fee = await record({
    operatedOn: '2026-03-05',
    type: 'fee',
    quantity: undefined,
    assetId: undefined,
    amount: 0.99,
  })

  const ofBroker = { userId: user, accountId: broker.id }
  assert.deepEqual(await entries(), [
    { operation: purchase.id, ...ofBroker, happenedOn: '2026-03-02', amount: '-1000.00' },
    { operation: sale.id, ...ofBroker, happenedOn: '2026-03-03', amount: '120.50' },
    { operation: dividend.id, ...ofBroker, happenedOn: '2026-03-04', amount: '7.89' },
    { operation: fee.id, ...ofBroker, happenedOn: '2026-03-05', amount: '-0.99' },
  ])
})

test('the entry holds the amount the operation was kept with, whatever was typed', async () => {
  const { record } = await setup()
  const operation = await record({ amount: undefined, unitPrice: 33.335, quantity: 3 })
  const typed = await record({ amount: 10.129, operatedOn: '2026-03-03' })
  assert.deepEqual(
    (await entries()).map(({ amount }) => amount),
    [`-${operation.amount}`, `-${typed.amount}`],
  )
})

test('the purchase a confirmed placement writes has its entry too', async () => {
  const { user, broker, asset } = await setup()
  const cash = await createAccount({ userId: user, name: 'Everyday', behavior: 'payment' })
  const plan = await createInvestmentPlan(user, {
    label: 'Monthly placement',
    accountId: cash.id,
    targetAccountId: broker.id,
    assetId: asset.id,
    amount: 100,
    periodUnit: 'month',
    firstDueOn: '2026-02-02',
  })
  const { operation } = await confirmNextOccurrence(user, plan.id, { quantity: 1.5 })
  assert.deepEqual(await entries(), [
    {
      operation: operation!.id,
      userId: user,
      accountId: broker.id,
      happenedOn: '2026-02-02',
      amount: '-100.00',
    },
  ])
})

test('a corrected operation takes its entry along, account, day and amount', async () => {
  const { user, other, record } = await setup()
  const { id } = await record({})
  await correctOperation(user, id, { accountId: other.id, operatedOn: '2026-03-09', amount: 1010.5 })
  assert.deepEqual(await entries(), [
    { operation: id, userId: user, accountId: other.id, happenedOn: '2026-03-09', amount: '-1010.50' },
  ])
})

test('an operation the image before recorded alone gains its entry when it is corrected', async () => {
  const { user, broker, record } = await setup()
  const { id } = await record({})
  await forgetEntry(id)
  await correctOperation(user, id, { amount: 900 })
  assert.deepEqual(await entries(), [
    { operation: id, userId: user, accountId: broker.id, happenedOn: '2026-03-02', amount: '-900.00' },
  ])
})

test('a deleted operation leaves no entry, whether it had one or not', async () => {
  const { user, record } = await setup()
  const kept = await record({ operatedOn: '2026-03-01' })
  const deleted = await record({})
  const alone = await record({ operatedOn: '2026-03-03' })
  await forgetEntry(alone.id)

  await deleteOperation(user, deleted.id)
  await deleteOperation(user, alone.id)
  assert.deepEqual(
    (await entries()).map(({ operation }) => operation),
    [kept.id],
  )
})

test('a refused gesture leaves the entries as they were', async () => {
  const { user, broker, asset, record } = await setup()
  const purchase = await record({})
  await record({ type: 'sell', quantity: 8, amount: 900, operatedOn: '2026-03-03' })
  const before = await entries()

  const fee = { accountId: broker.id, type: 'fee' as const, amount: 1, operatedOn: '2026-03-04' }
  const oversold = { ...fee, assetId: asset.id, type: 'sell' as const, quantity: 50 }
  await assert.rejects(recordOperations(user, [fee, oversold]), refused('oversold'))
  await assert.rejects(correctOperation(user, purchase.id, { quantity: 5, amount: 500 }), refused('oversold'))
  await assert.rejects(deleteOperation(user, purchase.id), refused('oversold'))

  assert.deepEqual(await entries(), before)
})
