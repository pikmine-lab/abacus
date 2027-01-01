import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, beforeEach, test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import * as ledger from '@abacus/ledger'
import { closeDb, db, type Executor, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { holdingsOf } from './cost.ts'
import {
  type CashLeg,
  correctOperation,
  deleteOperation,
  firstOperationOn,
  linkCashEntries,
  listOperations,
  type OperationEdit,
  type OperationSaid,
  recordOperations,
  recordPlanOperation,
  releaseMovement,
} from './operations.ts'
import { holdAssets, type Operation, tradesOf } from './rows.ts'
import {
  DEFAULT_OPERATION_SORT,
  OPERATION_SORTS,
  type OperationSort,
  type OperationSortField,
} from './vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'operations-owner'
const STRANGER = 'operations-stranger'

const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, 'a')}`
const MISSING = id(0)
const CHECKING = id(1)
const BROKER = id(2)
const SECOND_BROKER = id(3)
const CLOSED_BROKER = id(4)
const THEIR_BROKER = id(5)
const WORLD = id(11)
const HOUSE = id(12)
const THEIR_WORLD = id(13)
const TRANSFER = id(21)
const THEIR_TRANSFER = id(22)

const day = (text: string) => text as CalendarDate

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}

beforeEach(async () => {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified")
      values ('${OWNER}', 'owner', 'owner@test.local', true), ('${STRANGER}', 'stranger', 'stranger@test.local', true);
      insert into ledger.account (id, user_id, name, behavior, closed_on) values
        ('${CHECKING}', '${OWNER}', 'Everyday', 'payment', null), ('${BROKER}', '${OWNER}', 'Broker', 'investment', null),
        ('${SECOND_BROKER}', '${OWNER}', 'Second broker', 'investment', null),
        ('${CLOSED_BROKER}', '${OWNER}', 'Former broker', 'investment', '2026-01-31'),
        ('${THEIR_BROKER}', '${STRANGER}', 'Broker', 'investment', null);
      insert into investments.asset (id, user_id, name, nature) values
        ('${WORLD}', '${OWNER}', 'World', 'fund'), ('${HOUSE}', '${OWNER}', 'House share', 'real_estate'),
        ('${THEIR_WORLD}', '${STRANGER}', 'World', 'fund');
      insert into ledger.movement (id, user_id, happened_on, amount, source_account_id, target_account_id) values
        ('${TRANSFER}', '${OWNER}', '2026-02-01', 50, '${CHECKING}', '${BROKER}');
      insert into ledger.movement (id, user_id, happened_on, amount, target_account_id) values
        ('${THEIR_TRANSFER}', '${STRANGER}', '2026-02-01', 50, '${THEIR_BROKER}');
    `)
    .simple()
})
after(async () => {
  await empty()
  await closeDb()
})

const refused = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

/** The code a gesture is refused with, or null when it goes through. */
const refusalOf = async (gesture: Promise<unknown>): Promise<string | null> => {
  try {
    await gesture
    return null
  } catch (error) {
    if (error instanceof Refusal) return error.code
    throw error
  }
}

/** What a gesture does with the money the module gives back. */
async function settle(tx: Executor, userId: string, legs: readonly CashLeg[]): Promise<void> {
  const links: { operationId: string; entryId: string }[] = []
  for (const { operationId, entryId, entry } of legs)
    if (entryId) await ledger.correctCashEntry(tx, userId, entryId, entry)
    else links.push({ operationId, entryId: await ledger.recordCashEntry(tx, userId, entry) })
  await linkCashEntries(tx, userId, links)
}

const recordIn = async (tx: Executor, said: readonly OperationSaid[], userId = OWNER) => {
  const { operations, cash } = await recordOperations(tx, userId, said)
  await settle(tx, userId, cash)
  return operations
}
const record = (...said: OperationSaid[]) => inTransaction((tx) => recordIn(tx, said))

const correctIn = async (tx: Executor, operationId: string, edit: OperationEdit, userId = OWNER) => {
  const { operation, cash } = await correctOperation(tx, userId, operationId, edit)
  if (cash) await settle(tx, userId, [cash])
  return operation
}
const correct = (operationId: string, edit: OperationEdit, userId = OWNER) =>
  inTransaction((tx) => correctIn(tx, operationId, edit, userId))

const removeIn = async (tx: Executor, operationId: string, userId = OWNER) => {
  const entryId = await deleteOperation(tx, userId, operationId)
  await ledger.deleteCashEntry(tx, userId, entryId)
}
const remove = (operationId: string, userId = OWNER) =>
  inTransaction((tx) => removeIn(tx, operationId, userId))

type Said = Partial<OperationSaid>
const on = (operatedOn: string, type: OperationSaid['type'], said: Said): OperationSaid => ({
  accountId: BROKER,
  type,
  operatedOn: day(operatedOn),
  ...said,
})
const buy = (operatedOn: string, quantity: string, amount: string, said: Said = {}) =>
  on(operatedOn, 'buy', { assetId: WORLD, quantity, amount, ...said })
const sell = (operatedOn: string, quantity: string, amount: string, said: Said = {}) =>
  on(operatedOn, 'sell', { assetId: WORLD, quantity, amount, ...said })

const held = async (userId = OWNER) =>
  holdingsOf(await tradesOf(db(), userId), new Map(), day('9999-12-31')).map(
    ({ accountId, assetId, quantity, averageCost, costBasis }) => ({
      accountId,
      assetId,
      quantity,
      averageCost,
      costBasis,
    }),
  )
/** The cost of the one line held. */
const costOf = async () => {
  const [line, ...others] = await held()
  assert.equal(others.length, 0)
  return line?.costBasis
}

/** Every operation with the entry it has in the ledger, as the tables keep them. */
const rows = async () =>
  (
    await db()`
      select o.user_id, o.account_id, o.asset_id, o.type, o.quantity, o.amount, o.currency, o.operated_on,
             o.note, o.movement_id, e.account_id as paid_on, e.happened_on, e.amount as moved
      from investments.investment_operation o
      left join ledger.cash_entry e on e.id = o.cash_entry_id
      order by o.operated_on, o.created_at, o.id
    `
  ).map((row) => ({ ...row }))
const entries = async () => (await db()`select count(*)::int as n from ledger.cash_entry`)[0]!.n as number

test('what happens in an account is recorded as said, with the money each operation moves', async () => {
  const recorded = await record(
    buy('2026-01-05', '2.123456789', '300.005', { note: 'First order' }),
    on('2026-01-06', 'fee', { amount: '9' }),
    on('2026-01-07', 'dividend', { assetId: WORLD, amount: '12.3' }),
    sell('2026-01-08', '1', '160', { accountId: BROKER.toUpperCase(), assetId: WORLD.toUpperCase() }),
  )
  assert.deepEqual(
    recorded.map(({ id: _, ...operation }) => operation),
    [
      {
        accountId: BROKER,
        assetId: WORLD,
        type: 'buy',
        quantity: '2.12345679',
        amount: '300.01',
        currency: 'EUR',
        operatedOn: '2026-01-05',
        note: 'First order',
        movementId: null,
      },
      {
        accountId: BROKER,
        assetId: null,
        type: 'fee',
        quantity: null,
        amount: '9.00',
        currency: 'EUR',
        operatedOn: '2026-01-06',
        note: null,
        movementId: null,
      },
      {
        accountId: BROKER,
        assetId: WORLD,
        type: 'dividend',
        quantity: null,
        amount: '12.30',
        currency: 'EUR',
        operatedOn: '2026-01-07',
        note: null,
        movementId: null,
      },
      {
        accountId: BROKER,
        assetId: WORLD,
        type: 'sell',
        quantity: '1.00000000',
        amount: '160.00',
        currency: 'EUR',
        operatedOn: '2026-01-08',
        note: null,
        movementId: null,
      },
    ],
  )
  assert.deepEqual(
    await rows(),
    recorded.map(({ id: _, ...operation }, i) => ({
      userId: OWNER,
      ...operation,
      paidOn: BROKER,
      happenedOn: operation.operatedOn,
      moved: ['-300.01', '-9.00', '12.30', '160.00'][i],
    })),
  )
})

test('a fee may name the asset it is about', async () => {
  const [fee] = await record(on('2026-01-05', 'fee', { amount: '3', assetId: HOUSE }))
  assert.equal(fee!.assetId, HOUSE)
})

test('selling more than the account holds is refused', async () => {
  await record(buy('2026-01-05', '2', '200'), buy('2026-01-05', '5', '500', { accountId: SECOND_BROKER }))
  await assert.rejects(record(sell('2026-02-05', '3', '300')), refused('oversold'))
  await assert.rejects(record(sell('2026-02-05', '1', '300', { assetId: HOUSE })), refused('oversold'))
  // All of it, to the last decimal.
  await record(sell('2026-02-05', '2', '200'))
  await assert.rejects(record(sell('2026-02-06', '0.00000001', '1')), refused('oversold'))
  assert.deepEqual(
    (await held()).map(({ accountId, quantity }) => [accountId, quantity]),
    [[SECOND_BROKER, '5.00000000']],
  )
})

test('only an open investment account carries operations', async () => {
  const fee = (accountId: string) => record(on('2026-01-05', 'fee', { accountId, amount: '5' }))
  await assert.rejects(fee(CHECKING), refused('not_an_investment_account'))
  await assert.rejects(fee(CLOSED_BROKER), refused('account_closed'))
})

test('a batch is one declaration: a bad line leaves nothing behind', async () => {
  await assert.rejects(
    record(buy('2026-01-05', '1', '100'), sell('2026-01-06', '9', '900')),
    refused('oversold'),
  )
  assert.deepEqual([await rows(), await entries()], [[], 0])
  await assert.rejects(record(), refused('no_operations'))
})

/** A line whose every part is wrong, mended one part at a time. */
const WRONG: OperationSaid = {
  accountId: MISSING,
  assetId: MISSING,
  type: 'sell',
  quantity: '0',
  amount: '0',
  unitPrice: '1',
  operatedOn: day('2026-01-05'),
}

test('of several faults on a line, the same one is always said', async () => {
  const { amount: _amount, unitPrice: _price, quantity: _quantity, assetId: _asset, ...bare } = WRONG
  const steps: [RefusalCode, OperationSaid][] = [
    ['account_not_found', WRONG],
    ['not_an_investment_account', { ...WRONG, accountId: CHECKING }],
    ['account_closed', { ...WRONG, accountId: CLOSED_BROKER }],
    ['amount_or_unit_price', { ...WRONG, accountId: BROKER }],
    ['needs_quantity', { ...bare, accountId: BROKER, quantity: '0', unitPrice: '-1', assetId: MISSING }],
    ['needs_quantity', { ...bare, accountId: BROKER, type: 'dividend', unitPrice: '3' }],
    ['bad_amount', { ...bare, accountId: BROKER, quantity: '1', unitPrice: '0.004', assetId: MISSING }],
    ['bad_amount', { ...bare, accountId: BROKER, quantity: '1', unitPrice: '-2', assetId: MISSING }],
    ['bad_amount', { ...bare, accountId: BROKER }],
    ['bad_amount', { ...bare, accountId: BROKER, amount: '-1' }],
    ['bad_amount', { ...bare, accountId: BROKER, type: 'fee', amount: '0.00', quantity: '1' }],
    ['needs_quantity', { ...bare, accountId: BROKER, amount: '1' }],
    ['needs_quantity', { ...bare, accountId: BROKER, amount: '1', quantity: '-1', assetId: MISSING }],
    ['unexpected_quantity', { ...bare, accountId: BROKER, type: 'dividend', amount: '1', quantity: '0' }],
    ['unexpected_quantity', { ...bare, accountId: BROKER, type: 'fee', quantity: '2', unitPrice: '3' }],
    ['needs_asset', { ...bare, accountId: BROKER, amount: '1', quantity: '1' }],
    ['needs_asset', { ...bare, accountId: BROKER, type: 'dividend', amount: '1' }],
    ['asset_not_found', { ...bare, accountId: BROKER, amount: '1', quantity: '1', assetId: MISSING }],
    ['asset_not_found', { ...bare, accountId: BROKER, type: 'fee', amount: '1', assetId: MISSING }],
    ['oversold', { ...bare, accountId: BROKER, amount: '1', quantity: '1', assetId: WORLD }],
  ]
  for (const [code, line] of steps) assert.equal(await refusalOf(record(line)), code, JSON.stringify(line))
  assert.deepEqual(await rows(), [])
})

test('of several faulty lines, the first one is said', async () => {
  const fee = (said: Said) => on('2026-01-05', 'fee', { amount: '1', ...said })
  const faults: [RefusalCode, OperationSaid][] = [
    ['account_not_found', fee({ accountId: MISSING })],
    ['not_an_investment_account', fee({ accountId: CHECKING })],
    ['bad_amount', fee({ amount: '0' })],
    ['asset_not_found', fee({ assetId: MISSING })],
  ]
  for (const [code, first] of faults)
    for (const [, second] of faults)
      assert.equal(await refusalOf(record(fee({}), first, second)), code, JSON.stringify([first, second]))
})

test('nobody records on the account or the asset of someone else', async () => {
  const theirs: [RefusalCode, OperationSaid][] = [
    ['account_not_found', buy('2026-01-05', '1', '100', { accountId: THEIR_BROKER })],
    ['asset_not_found', buy('2026-01-05', '1', '100', { assetId: THEIR_WORLD })],
    ['asset_not_found', on('2026-01-05', 'dividend', { assetId: THEIR_WORLD, amount: '1' })],
  ]
  for (const [code, line] of theirs) await assert.rejects(record(line), refused(code))
  assert.deepEqual(await rows(), [])
})

test('a mistyped amount is corrected, and the average cost follows', async () => {
  // 130 a unit typed as 1300: exactly the slip that would misstate the holding for
  // as long as it is held.
  const [bought] = await record(buy('2026-01-05', '10', '13000'))
  assert.equal((await held())[0]!.averageCost, '1300.00000000')

  const corrected = await correct(bought!.id, { amount: '1300' })
  assert.deepEqual(corrected, { ...bought, amount: '1300.00' })
  assert.deepEqual(
    (await held()).map(({ averageCost, costBasis }) => [averageCost, costBasis]),
    [['130.00000000', '1300.00']],
  )
  assert.equal((await rows())[0]!.moved, '-1300.00')
})

test('a correction changes what it names, and the entry of the ledger with it', async () => {
  const [bought] = await record(buy('2026-01-05', '10', '1000', { note: 'Order 12' }))
  const corrected = await correct(bought!.id, {
    accountId: SECOND_BROKER,
    quantity: '4.000000005',
    amount: '500.005',
    operatedOn: day('2026-01-09'),
    note: null,
  })
  const expected = {
    ...bought,
    accountId: SECOND_BROKER,
    quantity: '4.00000001',
    amount: '500.01',
    operatedOn: '2026-01-09',
    note: null,
  }
  assert.deepEqual(corrected, expected)
  const { id: _, ...operation } = expected
  assert.deepEqual(await rows(), [
    { userId: OWNER, ...operation, paidOn: SECOND_BROKER, happenedOn: '2026-01-09', moved: '-500.01' },
  ])
  assert.equal(await entries(), 1)

  await correct(bought!.id, { note: 'Order 13' })
  assert.deepEqual((await rows())[0]!.note, 'Order 13')
})

test('a correction that says nothing changes nothing, not even the day it was last touched', async () => {
  const [bought] = await record(buy('2026-01-05', '10', '1000'))
  const touched = async () =>
    (await db()`select updated_at::text from investments.investment_operation`)[0]!.updatedAt
  const before = await touched()
  assert.deepEqual(await inTransaction((tx) => correctOperation(tx, OWNER, bought!.id, {})), {
    operation: bought,
    cash: null,
  })
  assert.equal(await touched(), before)
  await correct(bought!.id, { note: null })
  assert.notEqual(await touched(), before)
})

test('an operation that never happened is deleted, and its money comes back', async () => {
  const [, fee] = await record(buy('2026-01-05', '2', '300'), on('2026-01-05', 'fee', { amount: '9' }))
  await remove(fee!.id)
  assert.deepEqual(
    (await rows()).map(({ type, moved }) => [type, moved]),
    [['buy', '-300.00']],
  )
  assert.equal(await entries(), 1)
  assert.equal(await costOf(), '300.00')
  await assert.rejects(remove(fee!.id), refused('operation_not_found'))
})

test('a correction cannot leave a sale selling what was never held', async () => {
  const [bought, sold] = await record(buy('2026-01-05', '10', '1000'), sell('2026-02-05', '8', '900'))
  // Cutting the purchase down to 5 would leave the later sale of 8 impossible, and every
  // average cost after it meaningless. The final quantity would not tell: a purchase
  // made since covers it.
  await record(buy('2026-03-05', '20', '2000'))
  for (const edit of [
    { quantity: '5' },
    { operatedOn: day('2026-02-06') },
    { accountId: SECOND_BROKER },
  ] satisfies OperationEdit[])
    await assert.rejects(correct(bought!.id, edit), refused('oversold'))
  await assert.rejects(correct(sold!.id, { quantity: '10.00000001' }), refused('oversold'))
  await assert.rejects(correct(sold!.id, { accountId: SECOND_BROKER }), refused('oversold'))
  await assert.rejects(remove(bought!.id), refused('oversold'))
  // Refused as a whole: the operation and its money are untouched.
  assert.deepEqual(
    (await rows()).map(({ quantity, moved }) => [quantity, moved]),
    [
      ['10.00000000', '-1000.00'],
      ['8.00000000', '900.00'],
      ['20.00000000', '-2000.00'],
    ],
  )
  await correct(sold!.id, { quantity: '10' })
  await remove(sold!.id)
  await remove(bought!.id)
})

test('a sale dated before the purchase that covers it is refused', async () => {
  await record(buy('2026-02-10', '10', '1000'))
  await assert.rejects(record(sell('2026-02-09', '1', '110')), refused('oversold'))
  await record(buy('2026-01-05', '2', '200'))
  await record(sell('2026-02-09', '2', '220'))
  await assert.rejects(record(sell('2026-02-09', '0.5', '55')), refused('oversold'))
})

test('in a batch the days count, not the order of the lines', async () => {
  await record(sell('2026-02-10', '4', '440'), buy('2026-01-05', '10', '1000'))
  await assert.rejects(
    record(buy('2026-03-10', '9', '900'), sell('2026-03-09', '7', '770')),
    refused('oversold'),
  )
})

test('a batch keeps the order of its lines within a day', async () => {
  // Left to chance, half the times would go the other way.
  for (let time = 0; time < 40; time++) {
    await record(buy('2026-01-05', '10', '1000'), sell('2026-01-05', '5', '700'))
    assert.equal(await costOf(), '500.00')
    await db()`delete from investments.investment_operation`
  }
  for (const [lines, cost] of [
    [[sell('2026-02-05', '5', '700'), buy('2026-02-05', '5', '1000')], '1500.00'],
    [[buy('2026-02-05', '5', '1000'), sell('2026-02-05', '5', '700')], '1333.33'],
  ] as const)
    for (let time = 0; time < 10; time++) {
      await record(buy('2026-01-05', '10', '1000'))
      await record(...lines)
      assert.equal(await costOf(), cost)
      await db()`delete from investments.investment_operation`
    }
  // The purchase comes after in the batch, so after the sale.
  await assert.rejects(
    record(sell('2026-03-10', '9', '990'), buy('2026-03-10', '9', '900')),
    refused('oversold'),
  )
})

/** What the former version let in: a sale of 5 dated a month before the purchase of 10 that covers it. */
const soldTooSoon = async () => {
  const [bought, sold] = await record(buy('2026-01-05', '10', '1000'), sell('2026-02-05', '5', '550'))
  await db()`update investments.investment_operation set operated_on = '2026-03-05' where id = ${bought!.id}`
  await db()`update ledger.cash_entry set happened_on = '2026-03-05' where amount < 0`
  return { bought: bought!.id, sold: sold!.id }
}

test('a line already sold too soon stays correctable, as long as it does not get worse', async () => {
  const { bought, sold } = await soldTooSoon()
  await correct(sold, { note: 'Order 12' })
  // As the form of the web says it: everything, changed or not.
  await correct(bought, {
    accountId: BROKER,
    quantity: '10.00000000',
    amount: '1001',
    operatedOn: day('2026-03-05'),
    note: 'Order 13',
  })
  await assert.rejects(correct(sold, { quantity: '5.00000001' }), refused('oversold'))
  await assert.rejects(remove(bought), refused('oversold'))
  await correct(sold, { quantity: '4' })
  await assert.rejects(correct(sold, { quantity: '5' }), refused('oversold'))
  await record(buy('2026-03-06', '1', '100'))
  await correct(bought, { operatedOn: day('2026-02-04') })
  await assert.rejects(correct(bought, { operatedOn: day('2026-02-06') }), refused('oversold'))
})

test('a line already sold too soon still sells no more than it ends with', async () => {
  const { bought, sold } = await soldTooSoon()
  // Five are left. Six would not go as low as the sale of February did.
  await assert.rejects(record(sell('2026-04-05', '6', '660')), refused('oversold'))
  await assert.rejects(correct(bought, { quantity: '4' }), refused('oversold'))
  await record(sell('2026-04-05', '5', '550'))
  await remove(sold)
})

test('what a correction may not touch is what would make it another operation', async () => {
  const [fee] = await record(on('2026-01-05', 'fee', { amount: '12' }))
  await assert.rejects(correct(fee!.id, { quantity: '3' }), refused('unexpected_quantity'))
  await assert.rejects(correct(MISSING, { amount: '5' }), refused('operation_not_found'))
})

test('of several faults in a correction, the same one is always said', async () => {
  const [bought, fee] = await record(
    buy('2026-01-05', '10', '1000'),
    on('2026-01-05', 'fee', { amount: '1' }),
  )
  const wrong: OperationEdit = { quantity: '0', amount: '0', unitPrice: '1', accountId: MISSING }
  const { quantity: _quantity, ...noQuantity } = wrong
  const steps: [RefusalCode, string, OperationEdit][] = [
    ['operation_not_found', MISSING, wrong],
    ['unexpected_quantity', fee!.id, wrong],
    ['needs_quantity', bought!.id, wrong],
    ['bad_amount', bought!.id, { ...wrong, quantity: '1' }],
    ['bad_amount', bought!.id, { ...noQuantity, amount: '-1' }],
    ['amount_or_unit_price', bought!.id, { ...wrong, quantity: '1', amount: '1' }],
    ['account_not_found', bought!.id, { quantity: '1', amount: '1', accountId: MISSING }],
    ['not_an_investment_account', bought!.id, { amount: '1', accountId: CHECKING }],
  ]
  for (const [code, operationId, edit] of steps)
    assert.equal(await refusalOf(correct(operationId, edit)), code, JSON.stringify(edit))
})

test('an operation is not moved to a closed account, and stays correctable on the one it is on', async () => {
  const [bought] = await record(buy('2026-01-05', '10', '1000'))
  await assert.rejects(correct(bought!.id, { accountId: CLOSED_BROKER }), refused('account_closed'))
  await db()`update ledger.account set closed_on = '2026-02-01' where id = ${BROKER}`
  // The form of the web says the account it is on, whatever else is corrected.
  await correct(bought!.id, { accountId: BROKER.toUpperCase(), amount: '900' })
  await correct(bought!.id, { accountId: SECOND_BROKER })
  await assert.rejects(correct(bought!.id, { accountId: BROKER }), refused('account_closed'))
  const [row] = await rows()
  assert.deepEqual([row!.accountId, row!.amount], [SECOND_BROKER, '900.00'])
})

test('nobody corrects or deletes the operation of someone else, nor moves theirs to another person', async () => {
  const [bought, fee] = await record(
    buy('2026-01-05', '10', '1000'),
    on('2026-01-06', 'fee', { amount: '1' }),
  )
  for (const { id } of [bought!, fee!]) {
    await assert.rejects(correct(id, { amount: '2' }, STRANGER), refused('operation_not_found'))
    await assert.rejects(remove(id, STRANGER), refused('operation_not_found'))
  }
  await assert.rejects(correct(bought!.id, { accountId: THEIR_BROKER }), refused('account_not_found'))
  assert.deepEqual(
    (await rows()).map(({ amount }) => amount),
    ['1000.00', '1.00'],
  )
})

test('a trade declared by its unit price stores the exact cost basis', async () => {
  // How an existing position gets typed in: the quantity and the average acquisition
  // price the broker shows, never a total rebuilt from a valuation.
  const { amount: _, ...priced } = buy('2026-08-23', '12.5', '0', { unitPrice: '22.57' })
  await record(priced)
  // 12.5 x 22.57 = 282.125, and the total is what leaves the account, so it is the one
  // rounded to the cent. The average cost is derived from it and carries the remainder.
  const [line] = await held()
  assert.deepEqual([line!.costBasis, line!.averageCost], ['282.13', '22.57040000'])

  await assert.rejects(record({ ...priced, amount: '20' }), refused('amount_or_unit_price'))
  await assert.rejects(
    record(on('2026-08-23', 'fee', { unitPrice: '3' })),
    // A unit price with nothing to apply it to is not a total.
    refused('needs_quantity'),
  )
})

test('a total is the exact product of the unit price, rounded once to the cent', async () => {
  const { amount: _, ...priced } = buy('2026-08-23', '1.5', '0', { unitPrice: '0.67' })
  // 1.005, which a floating-point number holds as 1.00499999999999989.
  assert.equal((await record(priced))[0]!.amount, '1.01')
  const [bought] = await record(buy('2026-08-23', '1.5', '7'))
  assert.equal((await correct(bought!.id, { unitPrice: '0.67' })).amount, '1.01')
})

test('a correction by unit price recomputes the total from the quantity', async () => {
  const [bought] = await record(buy('2026-01-05', '10', '1000'))
  await correct(bought!.id, { unitPrice: '130' })
  assert.equal(await costOf(), '1300.00')
  // Quantity and unit price together: the total follows the corrected quantity.
  await correct(bought!.id, { quantity: '4', unitPrice: '130' })
  const [line] = await held()
  assert.deepEqual([line!.quantity, line!.costBasis], ['4.00000000', '520.00'])
})

test('what rounds to nothing or has too many digits is refused, to the last one that holds', async () => {
  const bounds: [RefusalCode | null, Said][] = [
    ['needs_quantity', { quantity: '0.000000004' }],
    [null, { quantity: '0.000000005' }],
    [null, { quantity: '999999999999.999999994' }],
    ['needs_quantity', { quantity: '999999999999.999999995' }],
    ['bad_amount', { amount: '0.004' }],
    [null, { amount: '0.005' }],
    [null, { amount: '9999999999.994' }],
    ['bad_amount', { amount: '9999999999.995' }],
  ]
  for (const [code, said] of bounds) {
    assert.equal(await refusalOf(record(buy('2026-01-05', '1', '1', said))), code, JSON.stringify(said))
    const [bought] = await record(buy('2026-01-06', '1', '1'))
    assert.equal(await refusalOf(correct(bought!.id, said)), code, JSON.stringify(said))
  }
  // The total of a unit price is held to the same bounds.
  const { amount: _, ...priced } = buy('2026-01-05', '100000', '0', { unitPrice: '100000' })
  await assert.rejects(record(priced), refused('bad_amount'))
  const [bought] = await record(buy('2026-01-07', '100000', '1'))
  for (const unitPrice of ['100000', '0.00000001', '0', '-1'])
    await assert.rejects(correct(bought!.id, { unitPrice }), refused('bad_amount'), unitPrice)
  // Said last of all the faults of a line, but for a sale that is not covered.
  await assert.rejects(
    record(sell('2026-01-05', '0.000000004', '0.004', { assetId: MISSING })),
    refused('asset_not_found'),
  )
  await assert.rejects(record(sell('2026-01-05', '9999', '0.004', { assetId: HOUSE })), refused('bad_amount'))
})

test('a dividend and a fee have no unit price', async () => {
  const [dividend] = await record(on('2026-01-05', 'dividend', { assetId: WORLD, amount: '12' }))
  await assert.rejects(correct(dividend!.id, { unitPrice: '3' }), refused('unexpected_quantity'))
  await assert.rejects(
    correct(dividend!.id, { unitPrice: '3', accountId: MISSING }),
    refused('account_not_found'),
  )
  assert.equal((await rows())[0]!.amount, '12.00')
})

test('the purchase of a placement is recorded with the transfer that paid for it', async () => {
  const said = { ...buy('2026-02-01', '0.5', '49.9'), movementId: TRANSFER }
  const { operation, cash } = await inTransaction(async (tx) => {
    const recorded = await recordPlanOperation(tx, OWNER, said)
    await settle(tx, OWNER, [recorded.cash])
    return recorded
  })
  assert.equal(operation.movementId, TRANSFER)
  assert.deepEqual(cash, {
    operationId: operation.id,
    entryId: null,
    entry: { accountId: BROKER, happenedOn: '2026-02-01', amount: '-49.90' },
  })
  const [row] = await rows()
  assert.deepEqual([row!.movementId, row!.quantity, row!.moved], [TRANSFER, '0.50000000', '-49.90'])

  const plan = (more: Partial<typeof said>) =>
    inTransaction((tx) => recordPlanOperation(tx, OWNER, { ...said, ...more }))
  for (const movementId of [MISSING, THEIR_TRANSFER])
    await assert.rejects(plan({ movementId }), refused('movement_not_found'))
  await assert.rejects(plan({ accountId: THEIR_BROKER }), refused('account_not_found'))
  await assert.rejects(plan({ assetId: THEIR_WORLD }), refused('asset_not_found'))
  await assert.rejects(plan({ quantity: '0' }), refused('needs_quantity'))
})

test('an operation stands without the movement that paid for it, for its owner only', async () => {
  const [fee] = await record(on('2026-02-01', 'fee', { amount: '2' }))
  await db()`update investments.investment_operation set movement_id = ${TRANSFER} where id = ${fee!.id}`
  const paidBy = async () => (await rows())[0]!.movementId
  await releaseMovement(db(), STRANGER, TRANSFER)
  await releaseMovement(db(), OWNER, MISSING)
  assert.equal(await paidBy(), TRANSFER)
  await releaseMovement(db(), OWNER, TRANSFER)
  assert.equal(await paidBy(), null)
})

const isDefect = (error: unknown) => error instanceof Error && !(error instanceof Refusal)

test('each operation is given its entry once, by its owner: anything else is a defect', async () => {
  const [fee] = await record(on('2026-02-01', 'fee', { amount: '2' }))
  const entry = { accountId: BROKER, happenedOn: day('2026-02-01'), amount: '-2' }
  const link = (operationId: string, userId = OWNER) =>
    inTransaction(async (tx) =>
      linkCashEntries(tx, userId, [{ operationId, entryId: await ledger.recordCashEntry(tx, OWNER, entry) }]),
    )
  await assert.rejects(link(fee!.id), isDefect)
  await assert.rejects(link(MISSING), isDefect)
  await db()`update investments.investment_operation set cash_entry_id = null`
  await assert.rejects(link(fee!.id, STRANGER), isDefect)
  await link(fee!.id)
  assert.equal((await rows())[0]!.moved, '-2.00')
  await linkCashEntries(db(), OWNER, [])
})

test('an operation without its entry is a defect, neither corrected nor deleted', async () => {
  const [fee] = await record(on('2026-02-01', 'fee', { amount: '2' }))
  await db()`update investments.investment_operation set cash_entry_id = null`
  await assert.rejects(correct(fee!.id, { amount: '3' }), isDefect)
  await assert.rejects(remove(fee!.id), isDefect)
  assert.equal((await rows())[0]!.amount, '2.00')
})

/** What `second` gives, started once `first` has written, which commits once it waits. */
async function meanwhile<T>(
  first: (tx: Executor) => Promise<unknown>,
  second: (tx: Executor) => Promise<T>,
): Promise<T> {
  let started: Promise<T> | undefined
  await inTransaction(async (tx) => {
    const [{ pid }] = await tx<[{ pid: number }]>`select pg_backend_pid() as pid`
    await first(tx)
    let ended = false
    started = inTransaction(second).finally(() => {
      ended = true
    })
    // Awaited below: until then, a failure of the first one is the one to report.
    started.catch(() => {})
    for (let waits = false; !waits; ) {
      assert.ok(!ended, 'the second one did not wait for the first')
      ;[{ waits } = { waits: false }] = await db()<{ waits: boolean }[]>`
        select exists (select from pg_locks where not granted and ${pid} = any(pg_blocking_pids(pid))) as waits
      `
    }
  })
  return (await started) ?? assert.fail('the second one never started')
}

const TIMEOUT = { timeout: 20_000 }

test('of two sales of everything at once, the second one is refused', TIMEOUT, async () => {
  await record(buy('2026-01-05', '10', '1000'), buy('2026-01-05', '3', '300', { assetId: HOUSE }))
  const sellAll = (tx: Executor) => recordIn(tx, [sell('2026-02-05', '10', '1100')])
  await assert.rejects(meanwhile(sellAll, sellAll), refused('oversold'))
  // Named in another order, two batches wait for one another and never both ways.
  const both =
    (...assetIds: string[]) =>
    (tx: Executor) =>
      recordIn(
        tx,
        assetIds.map((assetId) => sell('2026-02-06', '2', '200', { assetId })),
      )
  await record(buy('2026-01-05', '4', '400'))
  await assert.rejects(meanwhile(both(WORLD, HOUSE), both(HOUSE, WORLD)), refused('oversold'))
  assert.equal((await rows()).length, 6)
})

test('two batches about one asset sent at once never mix their lines', TIMEOUT, async () => {
  const batch = (note: string) => (tx: Executor) =>
    recordIn(
      tx,
      Array.from({ length: 200 }, (_, i) => buy('2026-01-05', '1', `${i + 1}`, { note })),
    )
  // The second one opened its transaction first, and waited for the first one.
  const opened = Promise.withResolvers<void>()
  const late = Promise.withResolvers<void>()
  const second = inTransaction(async (tx) => {
    await tx`select now()`
    opened.resolve()
    await late.promise
    return await batch('second')(tx)
  })
  await opened.promise
  await inTransaction(batch('first'))
  late.resolve()
  await second
  assert.deepEqual(
    (await rows()).map(({ note, amount }) => [note, amount]),
    ['first', 'second'].flatMap((note) => Array.from({ length: 200 }, (_, i) => [note, `${i + 1}.00`])),
  )
})

test('a sale and what would take its shares away at once never both go through', TIMEOUT, async () => {
  const takeaways: [string, (tx: Executor, bought: string) => Promise<unknown>][] = [
    ['cut down', (tx, bought) => correctIn(tx, bought, { quantity: '5' })],
    ['moved', (tx, bought) => correctIn(tx, bought, { accountId: SECOND_BROKER })],
    ['deleted', (tx, bought) => removeIn(tx, bought)],
  ]
  for (const [what, takeaway] of takeaways)
    for (const saleFirst of [true, false]) {
      await db()`delete from investments.investment_operation`
      const [bought] = await record(buy('2026-01-05', '10', '1000'))
      const sale = (tx: Executor) => recordIn(tx, [sell('2026-02-05', '8', '880')])
      const take = (tx: Executor) => takeaway(tx, bought!.id)
      await assert.rejects(
        saleFirst ? meanwhile(sale, take) : meanwhile(take, sale),
        refused('oversold'),
        `${what}, ${saleFirst ? 'after' : 'before'} the sale`,
      )
    }
})

test('two corrections of an operation at once are both kept', TIMEOUT, async () => {
  const [bought, fee] = await record(
    buy('2026-01-05', '10', '1000'),
    on('2026-01-05', 'fee', { amount: '1' }),
  )
  for (const operation of [bought!, fee!]) {
    const corrected = await meanwhile(
      (tx) => correctIn(tx, operation.id, { amount: '7' }),
      (tx) => correctIn(tx, operation.id, { note: 'Order 12' }),
    )
    assert.deepEqual([corrected.amount, corrected.note], ['7.00', 'Order 12'])
  }
  assert.deepEqual(
    (await rows()).map(({ amount, moved }) => [amount, moved]),
    [
      ['7.00', '-7.00'],
      ['7.00', '-7.00'],
    ],
  )
})

test('an operation being deleted is waited for, then not found', TIMEOUT, async () => {
  const [bought, fee] = await record(
    buy('2026-01-05', '10', '1000'),
    on('2026-01-05', 'fee', { amount: '1' }),
  )
  await assert.rejects(
    meanwhile(
      (tx) => removeIn(tx, bought!.id),
      (tx) => correctIn(tx, bought!.id, { amount: '7' }),
    ),
    refused('operation_not_found'),
  )
  await assert.rejects(
    meanwhile(
      (tx) => removeIn(tx, fee!.id),
      (tx) => removeIn(tx, fee!.id),
    ),
    refused('operation_not_found'),
  )
  assert.equal(await entries(), 0)
})

const forget = async (tx: Executor, assetId: string) => {
  await holdAssets(tx, OWNER, [assetId], 'drop')
  const [named] = await tx`
    select count(*)::int as n from investments.investment_operation where asset_id = ${assetId}
  `
  if (named!.n > 0) throw new Refusal('asset_has_operations', 'Something happened on it')
  await tx`delete from investments.asset where id = ${assetId}`
  return 'forgotten'
}

test('an asset is either named by an operation or forgotten, never both', TIMEOUT, async () => {
  const named = [buy('2026-01-05', '1', '100'), on('2026-01-05', 'dividend', { assetId: HOUSE, amount: '1' })]
  for (const line of named) {
    const assetId = line.assetId!
    await assert.rejects(
      meanwhile(
        (tx) => recordIn(tx, [line]),
        (tx) => forget(tx, assetId),
      ),
      refused('asset_has_operations'),
    )
    const [operation] = await rows()
    await db()`delete from investments.investment_operation`
    assert.equal(operation!.assetId, assetId)
    await assert.rejects(
      meanwhile(
        (tx) => forget(tx, assetId),
        (tx) => recordIn(tx, [line]),
      ),
      refused('asset_not_found'),
    )
  }
  assert.deepEqual(await rows(), [])
})

test(
  'an operation deleted with its asset meanwhile is not found, rather than its asset',
  TIMEOUT,
  async () => {
    const [bought] = await record(buy('2026-01-05', '10', '1000'))
    await assert.rejects(
      meanwhile(
        async (tx) => {
          await removeIn(tx, bought!.id)
          await forget(tx, WORLD)
        },
        (tx) => correctIn(tx, bought!.id, { amount: '7' }),
      ),
      refused('operation_not_found'),
    )
  },
)

test('an account changes its nature or carries an operation, never both', TIMEOUT, async () => {
  const fee = on('2026-01-05', 'fee', { amount: '1' })
  const [moving] = await record({ ...fee, accountId: SECOND_BROKER })
  const gestures: [string, (tx: Executor) => Promise<unknown>][] = [
    ['recorded', (tx) => recordIn(tx, [fee])],
    ['moved', (tx) => correctIn(tx, moving!.id, { accountId: BROKER })],
  ]
  const change = (tx: Executor) => ledger.editAccount(tx, OWNER, BROKER, { behavior: 'payment' })
  for (const [what, gesture] of gestures) {
    await assert.rejects(meanwhile(change, gesture), refused('not_an_investment_account'), what)
    await db()`update ledger.account set behavior = 'investment' where id = ${BROKER}`
    await assert.rejects(meanwhile(gesture, change), refused('account_has_operations'), what)
    await db()`delete from investments.investment_operation where account_id = ${BROKER} and id <> ${moving!.id}`
    await db()`delete from ledger.cash_entry e where not exists (
      select from investments.investment_operation o where o.cash_entry_id = e.id
    )`
  }
})

test('a history starts the day of the first operation, and never without one', async () => {
  assert.equal(await firstOperationOn(db(), OWNER), null)
  await record(on('2026-02-01', 'fee', { amount: '2' }), buy('2025-12-30', '1', '100'))
  assert.equal(await firstOperationOn(db(), OWNER), '2025-12-30')
  assert.equal(await firstOperationOn(db(), STRANGER), null)
})

const DATE = DEFAULT_OPERATION_SORT
const by = (field: OperationSortField, direction: OperationSort['direction']): OperationSort => ({
  field,
  direction,
})
const EVERY_SORT = (Object.keys(OPERATION_SORTS) as OperationSortField[]).flatMap((field) => [
  by(field, 'asc'),
  by(field, 'desc'),
])

type Filters = Parameters<typeof listOperations>[2]
const list = (sort: OperationSort, limit: number, filters: Filters = {}, after?: string, userId = OWNER) =>
  listOperations(db(), userId, filters, { sort, limit, ...(after === undefined ? {} : { after }) })
/** The notes of a whole list, which say what each operation is. */
const notes = async (sort: OperationSort = DATE, filters: Filters = {}, userId = OWNER) =>
  (await list(sort, 100, filters, undefined, userId)).operations.map(({ note }) => note)

test('a list of operations is ordered whole, so that a page holds the right ones', async () => {
  const [first, second, third] = await record(
    buy('2026-01-05', '1', '100'),
    buy('2026-02-05', '1', '800'),
    buy('2026-03-05', '1', '300'),
  )
  assert.deepEqual((await list(DATE, 1)).operations, [third])
  assert.deepEqual((await list(by('amount', 'desc'), 1)).operations, [second])
  const { operations, next } = await list(by('amount', 'asc'), 2)
  assert.deepEqual(operations, [first, third])
  assert.deepEqual(await list(by('amount', 'asc'), 2, {}, next!), { operations: [second], next: null })
  assert.deepEqual(await list(DATE, 3), { operations: [third, second, first], next: null })
  assert.deepEqual(await list(DATE, 3, {}, undefined, STRANGER), { operations: [], next: null })
})

test('a list is ordered on what it is asked for, what has none last, then the most recent first', async () => {
  await record(
    buy('2026-01-05', '10', '900', { note: 'a' }),
    buy('2026-01-05', '9', '1000', { note: 'b', assetId: HOUSE }),
    on('2026-01-07', 'fee', { amount: '5', note: 'c' }),
    on('2026-01-06', 'dividend', { amount: '5', note: 'd', assetId: WORLD }),
  )
  const expected: [OperationSort, string][] = [
    [by('date', 'desc'), 'cdba'],
    [by('date', 'asc'), 'badc'],
    [by('type', 'asc'), 'badc'],
    [by('type', 'desc'), 'cdba'],
    [by('asset', 'asc'), 'bdac'],
    [by('asset', 'desc'), 'dabc'],
    [by('quantity', 'desc'), 'abcd'],
    [by('quantity', 'asc'), 'bacd'],
    [by('amount', 'desc'), 'bacd'],
    [by('amount', 'asc'), 'cdab'],
  ]
  for (const [sort, order] of expected)
    assert.equal((await notes(sort)).join(''), order, `${sort.field} ${sort.direction}`)
})

test('a list is narrowed to an account, to an asset or to both, and never to those of someone else', async () => {
  await record(
    buy('2026-01-05', '1', '1', { note: 'a' }),
    buy('2026-01-05', '1', '1', { note: 'b', assetId: HOUSE }),
    buy('2026-01-05', '1', '1', { note: 'c', accountId: SECOND_BROKER }),
  )
  await inTransaction((tx) =>
    recordIn(
      tx,
      [buy('2026-01-05', '1', '1', { note: 'theirs', accountId: THEIR_BROKER, assetId: THEIR_WORLD })],
      STRANGER,
    ),
  )
  assert.deepEqual(await notes(DATE, { accountId: BROKER }), ['b', 'a'])
  assert.deepEqual(await notes(DATE, { assetId: WORLD }), ['c', 'a'])
  assert.deepEqual(await notes(DATE, { accountId: BROKER, assetId: WORLD }), ['a'])
  for (const theirs of [{ accountId: THEIR_BROKER }, { assetId: THEIR_WORLD }, { accountId: MISSING }])
    assert.deepEqual(await notes(DATE, theirs), [])
  assert.deepEqual(await notes(DATE, {}, STRANGER), ['theirs'])
})

test('page after page, every order gives each operation once, however many are equal', async () => {
  // A thousand, on five days, at four moments, over names a cursor could trip on.
  await db()`
    insert into investments.asset (user_id, name, nature)
    select ${OWNER}, name, 'other' from unnest(${['', 'a.b.c', 'é', 'e', 'line\nbreak', '"quoted"', '100', '16']}::text[]) as name
  `
  await db()`
    insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on, created_at)
    select ${OWNER}, ${BROKER}, a.id, kind, case when kind in ('buy', 'sell') then 1 + n % 12 end, 1 + n % 13,
           date '2026-01-05' + n % 5, timestamptz '2026-02-01 10:00:00.000001Z' + n % 4 * interval '1 microsecond'
    from generate_series(1, 1000) n
    cross join lateral (select (array['buy', 'sell', 'dividend', 'fee'])[1 + n % 4] as kind) k
    left join (select id, row_number() over (order by id) - 1 as place from investments.asset where user_id = ${OWNER}) a
      on kind <> 'fee' and a.place = n / 4 % 10
  `
  for (const sort of EVERY_SORT) {
    const whole = (await list(sort, 2000)).operations
    assert.equal(new Set(whole.map(({ id }) => id)).size, 1000)
    for (const limit of [1, 37, 500, 1000].slice(sort === EVERY_SORT[0] ? 0 : 1)) {
      const read: Operation[] = []
      for (let after: string | null | undefined; after !== null; ) {
        const page = await list(sort, limit, {}, after)
        assert.ok(page.operations.length > 0)
        read.push(...page.operations)
        after = page.next
      }
      assert.deepEqual(
        read.map(({ id }) => id),
        whole.map(({ id }) => id),
        `${sort.field} ${sort.direction}, ${limit} at a time`,
      )
    }
  }
})

test('what is recorded, corrected or deleted between two pages moves none of the others', async () => {
  const recorded = await record(
    ...['a', 'b', 'c', 'd', 'e'].map((note, i) => buy(`2026-01-0${i + 1}`, '1', '1', { note })),
  )
  const { operations, next } = await list(DATE, 2)
  assert.deepEqual(
    operations.map(({ note }) => note),
    ['e', 'd'],
  )
  await remove(recorded[3]!.id)
  await correct(recorded[4]!.id, { operatedOn: day('2026-01-20') })
  await record(buy('2026-01-21', '1', '1', { note: 'f' }))
  assert.deepEqual(
    (await list(DATE, 10, {}, next!)).operations.map(({ note }) => note),
    ['c', 'b', 'a'],
  )
})

test('a place in the list that no page gave, or gave for another order, is refused', async () => {
  await record(
    ...Array.from({ length: 3 }, () => buy('2026-01-05', '1', '1')),
    ...Array.from({ length: 3 }, () => on('2026-01-05', 'fee', { amount: '1' })),
  )
  const isBad = refused('bad_cursor')
  for (const sort of EVERY_SORT)
    for (const limit of [1, 4]) {
      const { next } = await list(sort, limit)
      for (const other of EVERY_SORT)
        if (other !== sort) await assert.rejects(list(other, 1, {}, next!), isBad)
      for (const altered of [next!.slice(0, -1), next!.slice(1), `${next}A`, `${next} `, next!.toLowerCase()])
        await assert.rejects(list(sort, 1, {}, altered), isBad)
    }
  for (const text of ['', 'next', '\0', '[]', 'e30', 'bnVsbA', Buffer.from('[1,2]').toString('base64url')])
    await assert.rejects(list(DATE, 1, {}, text), isBad)
})

test('a place altered anywhere, or that says something else, is refused in every order', async () => {
  await record(
    ...Array.from({ length: 2 }, () => buy('2026-01-05', '1', '1')),
    ...Array.from({ length: 2 }, () => on('2026-01-05', 'fee', { amount: '1' })),
  )
  const isBad = refused('bad_cursor')
  for (const sort of EVERY_SORT) {
    const { field, direction } = sort
    const next = (await list(sort, 1)).next!
    const text = Buffer.from(next.slice(0, -8), 'base64url').toString()
    // What breaks a text in quotes, in the place of each character in turn.
    for (const broken of ['\n', '"', '\\'])
      for (let n = 0; n < text.length; n++) {
        const altered = Buffer.from(text.slice(0, n) + broken + text.slice(n + 1)).toString('base64url')
        if (text[n] !== broken) await assert.rejects(list(sort, 1, {}, altered + next.slice(-8)), isBad)
      }
    for (const length of [0, 1, 7, 8, 9, next.length - 9, next.length - 1])
      await assert.rejects(list(sort, 1, {}, next.slice(0, length)), isBad)
    for (const other of [
      null,
      1,
      {},
      [],
      [field],
      [field, direction],
      { field, direction },
      [[field, direction]],
    ])
      await assert.rejects(
        list(sort, 1, {}, Buffer.from(JSON.stringify(other)).toString('base64url') + next.slice(-8)),
        isBad,
      )
  }
})

test('a place made up with care is refused too, before the database stops on it', async () => {
  const made = (place: readonly unknown[]) => {
    const text = JSON.stringify(place)
    const digest = createHash('sha256').update(text).digest('base64url').slice(0, 8)
    return Buffer.from(text).toString('base64url') + digest
  }
  const [DAY, MOMENT] = ['2026-01-05', '1767607200000001']
  await record(buy('2026-01-06', '1', '1'), buy('2026-01-04', '1', '1'))
  // The way a page makes one, so that the others are refused for what they hold.
  assert.equal(
    (await list(DATE, 9, {}, made(['date', 'desc', DAY, DAY, MOMENT, WORLD]))).operations.length,
    1,
  )
  const places: [OperationSort, readonly unknown[]][] = [
    [DATE, ['date', 'desc', DAY, DAY, MOMENT]],
    [DATE, ['date', 'desc', DAY, DAY, MOMENT, WORLD, WORLD]],
    [DATE, ['date', 'desc', DAY, DAY, MOMENT, 'not an id']],
    [DATE, ['date', 'desc', DAY, DAY, '99999999999999999999', WORLD]],
    [DATE, ['date', 'desc', DAY, DAY, 'now', WORLD]],
    [DATE, ['date', 'desc', '2026-02-31', '2026-02-31', MOMENT, WORLD]],
    [DATE, ['date', 'desc', '0000-01-01', '0000-01-01', MOMENT, WORLD]],
    [DATE, ['date', 'desc', 'today', DAY, MOMENT, WORLD]],
    [DATE, ['date', 'desc', 5, DAY, MOMENT, WORLD]],
    [by('amount', 'desc'), ['amount', 'desc', '1.00', '2026-02-31', MOMENT, WORLD]],
    [by('amount', 'desc'), ['amount', 'desc', 'NaN', DAY, MOMENT, WORLD]],
    [by('quantity', 'asc'), ['quantity', 'asc', 'many', DAY, MOMENT, WORLD]],
    [by('asset', 'asc'), ['asset', 'asc', '\0', DAY, MOMENT, WORLD]],
  ]
  for (const [sort, place] of places)
    await assert.rejects(list(sort, 1, {}, made(place)), refused('bad_cursor'), JSON.stringify(place))
})
