import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  accounts,
  type Context,
  closeAccount,
  contextFor,
  correctOperation,
  createAccount,
  declareAsset,
  declareMovement,
  deleteOperation,
  Refusal,
  type RefusalCode,
  recordBalanceCheck,
  recordOperations,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
    await tx`delete from market.instrument`
  })

let person: Context
let stranger: Context
let checking: string
let broker: string
let other: string
let house: string

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
  checking = (await createAccount(person, { name: 'Checking', behavior: 'payment' })).id
  broker = (await createAccount(person, { name: 'Broker', behavior: 'investment' })).id
  other = (await createAccount(person, { name: 'Other broker', behavior: 'investment' })).id
  house = (await declareAsset(person, { name: 'House share' })).asset.id
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const NOBODY = '0b9a5c1e-7c1b-4f0b-9b57-0d1c6e2f3a4b'

type Line = Parameters<typeof recordOperations>[1]['operations'][number]

/** An instrument a search found, which nobody declared yet. */
const found = (priceSourceRef: string, name = priceSourceRef) => ({
  name,
  instrument: { kind: 'fund', priceSource: 'yahoo', priceSourceRef, name: 'Found' } as const,
})

/** A purchase of ten shares for 1,000 euros, or what is said instead. */
const purchase = (said: Partial<Line> = {}): Line => ({
  accountId: broker,
  asset: { id: house },
  type: 'buy',
  quantity: '10',
  amount: '1000',
  operatedOn: '2026-03-02',
  ...said,
})
const fee = (said: Partial<Line> = {}): Line => ({
  accountId: broker,
  type: 'fee',
  amount: '12',
  operatedOn: '2026-03-02',
  ...said,
})

const record = async (...operations: Line[]) => (await recordOperations(person, { operations })).operations
const recordOne = async (line: Line) => (await record(line))[0]!

const balanceOf = async (accountId: string) =>
  (await accounts(person, {})).find(({ id }) => id === accountId)?.balance.amount

/** Every cash entry with the operation that keeps it, and the other way round: a null is an orphan. */
const moved = async () => [
  ...(await db()`
    select o.id as operation, e.user_id, e.account_id, e.happened_on, e.amount
    from ledger.cash_entry e full join investments.investment_operation o on o.cash_entry_id = e.id
    order by e.happened_on, e.amount
  `),
]

/** Everything these gestures write, one text per row. */
const kept = async () => {
  const rows = await db()<{ row: string }[]>`
    select i::text as row from market.instrument i
    union all select a::text from investments.asset a
    union all select o::text from investments.investment_operation o
    union all select e::text from ledger.cash_entry e
    order by 1
  `
  return rows.map(({ row }) => row)
}

/** Refused with this code, and nothing is written, not even on the way. */
async function refusedWhole(code: RefusalCode, gesture: () => Promise<unknown>) {
  const before = await kept()
  await assert.rejects(gesture(), refusal(code), code)
  assert.deepEqual(await kept(), before, code)
}

test('an operation comes back as it is kept, and its money goes to the ledger', async () => {
  const [bought, charged] = await record(
    purchase({ quantity: '3', amount: undefined, unitPrice: '33.335', note: 'first step' }),
    fee({ amount: '0.99', operatedOn: '2026-03-03' }),
  )
  const { id, ...rest } = bought!
  assert.deepEqual(rest, {
    accountId: broker,
    assetId: house,
    type: 'buy',
    quantity: '3.00000000',
    amount: { amount: '100.01', currency: 'EUR' },
    operatedOn: '2026-03-02',
    note: 'first step',
    movementId: null,
  })
  assert.deepEqual([charged?.assetId, charged?.quantity, charged?.note], [null, null, null])
  const ofBroker = { userId: person.userId, accountId: broker }
  assert.deepEqual(await moved(), [
    { operation: id, ...ofBroker, happenedOn: '2026-03-02', amount: '-100.01' },
    { operation: charged?.id, ...ofBroker, happenedOn: '2026-03-03', amount: '-0.99' },
  ])
})

test('the balance of an investment account is its cash, operations included', async () => {
  // Funding the account is a movement: an internal transfer, neutral.
  await declareMovement(person, {
    happenedOn: '2026-01-02',
    amount: '5000',
    sourceAccountId: checking,
    targetAccountId: broker,
  })
  await record(
    purchase({ quantity: '3', amount: '3000', operatedOn: '2026-01-05' }),
    fee({ operatedOn: '2026-01-05' }),
    { accountId: broker, asset: { id: house }, type: 'dividend', amount: '40', operatedOn: '2026-02-01' },
    purchase({ type: 'sell', quantity: '1', amount: '1100', operatedOn: '2026-03-01' }),
  )
  assert.equal(await balanceOf(broker), '3128.00') // 5000 - 3000 - 12 + 40 + 1100
  // The purchase never counted as spending: it left the checking account untouched.
  assert.equal(await balanceOf(checking), '-5000.00')
})

test('the balance follows each correction and each deletion, to the cent', async () => {
  const { id } = await recordOne(purchase({ amount: '1000.10' }))
  const charged = await recordOne(fee({ amount: '0.07' }))
  assert.equal(await balanceOf(broker), '-1000.17')

  await correctOperation(person, { id, amount: '999.995' })
  assert.equal(await balanceOf(broker), '-1000.07')
  await correctOperation(person, { id, unitPrice: '33.333' })
  assert.equal(await balanceOf(broker), '-333.40')
  await correctOperation(person, { id, quantity: '3', unitPrice: '33.335' })
  assert.equal(await balanceOf(broker), '-100.08')

  await correctOperation(person, { id, accountId: other })
  assert.deepEqual([await balanceOf(broker), await balanceOf(other)], ['-0.07', '-100.01'])

  // A day to come has not moved anything yet.
  await correctOperation(person, { id, operatedOn: '2999-01-01' })
  assert.equal(await balanceOf(other), '0.00')
  await correctOperation(person, { id, operatedOn: person.today })
  assert.equal(await balanceOf(other), '-100.01')

  // What does not touch the money leaves it alone.
  await correctOperation(person, { id, note: 'why' })
  await correctOperation(person, { id })
  assert.equal(await balanceOf(other), '-100.01')

  // A purchase typed for a sale is deleted, and recorded again the other way.
  await deleteOperation(person, { id: charged.id })
  assert.equal(await balanceOf(broker), '0.00')
  await record(fee({ type: 'dividend', asset: { id: house }, amount: '0.07' }))
  assert.equal(await balanceOf(broker), '0.07')

  await deleteOperation(person, { id })
  assert.equal(await balanceOf(other), '0.00')
  assert.equal((await moved()).length, 1)
})

test('a balance check on an investment account sees its operations', async () => {
  // A holding declared without the transfer that funded it: how an existing portfolio gets typed in.
  await record(purchase({ quantity: '8', amount: '4795.1', operatedOn: '2026-08-22' }))
  const check = await recordBalanceCheck(person, {
    accountId: broker,
    declaredBalance: '12.5',
    checkedOn: '2026-08-22',
  })
  assert.equal(check.computedBalance.amount, '-4795.10')
  assert.equal(check.gap.amount, '4807.60')
})

test('a purchase and a fee take cash out of the account, a sale and a dividend put some in', async () => {
  const [bought, sold, received, charged] = await record(
    purchase(),
    purchase({ type: 'sell', quantity: '1', amount: '120.5', operatedOn: '2026-03-03' }),
    fee({ type: 'dividend', asset: { id: house }, amount: '7.89', operatedOn: '2026-03-04' }),
    fee({ amount: '0.99', operatedOn: '2026-03-05' }),
  )
  const ofBroker = { userId: person.userId, accountId: broker }
  assert.deepEqual(await moved(), [
    { operation: bought?.id, ...ofBroker, happenedOn: '2026-03-02', amount: '-1000.00' },
    { operation: sold?.id, ...ofBroker, happenedOn: '2026-03-03', amount: '120.50' },
    { operation: received?.id, ...ofBroker, happenedOn: '2026-03-04', amount: '7.89' },
    { operation: charged?.id, ...ofBroker, happenedOn: '2026-03-05', amount: '-0.99' },
  ])
})

test('a corrected operation takes its entry along, account, day and amount', async () => {
  const { id, ...recorded } = await recordOne(purchase({ note: 'typed in a hurry' }))
  const [before] = await db()`select id from ledger.cash_entry`
  const { operation } = await correctOperation(person, {
    id,
    accountId: other,
    operatedOn: '2026-03-09',
    amount: '1010.5',
    note: null,
  })
  assert.deepEqual(operation, {
    ...recorded,
    id,
    accountId: other,
    amount: { amount: '1010.50', currency: 'EUR' },
    operatedOn: '2026-03-09',
    note: null,
  })
  assert.deepEqual(await moved(), [
    {
      operation: id,
      userId: person.userId,
      accountId: other,
      happenedOn: '2026-03-09',
      amount: '-1010.50',
    },
  ])
  // The same entry, not another one.
  assert.deepEqual(await db()`select id from ledger.cash_entry`, await db()`select ${before!.id}::uuid as id`)
})

test('a deleted operation leaves no entry, and the others keep theirs', async () => {
  const [first, second] = await record(fee({ amount: '1' }), fee({ amount: '2' }))
  assert.equal(await deleteOperation(person, { id: second!.id }), undefined)
  assert.deepEqual(
    (await moved()).map(({ operation, amount }) => [operation, amount]),
    [[first!.id, '-1.00']],
  )
  await refusedWhole('operation_not_found', () => deleteOperation(person, { id: second!.id }))
})

test('a refused gesture leaves the operations and the entries as they were', async () => {
  const bought = await recordOne(purchase())
  const sale = purchase({ type: 'sell', quantity: '8', amount: '900', operatedOn: '2026-03-03' })
  const sold = await recordOne(sale)

  await refusedWhole('oversold', () => record(fee(), { ...sale, quantity: '50' }))
  await refusedWhole('oversold', () => correctOperation(person, { id: bought.id, quantity: '5' }))
  await refusedWhole('oversold', () => correctOperation(person, { id: bought.id, accountId: other }))
  await refusedWhole('oversold', () => deleteOperation(person, { id: bought.id }))
  await refusedWhole('bad_amount', () => correctOperation(person, { id: sold.id, amount: '0' }))
  await refusedWhole('needs_quantity', () => correctOperation(person, { id: sold.id, quantity: '-1' }))
  await refusedWhole('amount_or_unit_price', () =>
    correctOperation(person, { id: sold.id, amount: '1', unitPrice: '1' }),
  )
  await refusedWhole('bad_day', () => correctOperation(person, { id: sold.id, operatedOn: '2026-02-30' }))
})

test('a purchase and its sale on the same day go in one declaration, in the order said', async () => {
  const sale = purchase({ type: 'sell', amount: '1100' })
  const operations = await record(purchase(), sale, fee())
  assert.deepEqual(
    operations.map(({ type }) => type),
    ['buy', 'sell', 'fee'],
  )
  await refusedWhole('oversold', () => record({ ...sale, accountId: other }, purchase({ accountId: other })))
})

test('a declaration holds from one operation to 500, and a single one refused cancels them all', async () => {
  const lines = (count: number) => Array.from({ length: count }, (_, i) => fee({ amount: `${i + 1}` }))
  await refusedWhole('no_operations', () => record())
  await refusedWhole('invalid_input', () => record(...lines(501)))
  await refusedWhole('bad_amount', () => record(...lines(499), fee({ amount: '0' })))

  assert.deepEqual(
    (await record(...lines(500))).map(({ amount: { amount } }) => amount),
    lines(500).map(({ amount }) => `${amount}.00`),
  )
  assert.equal(await balanceOf(broker), '-125250.00')
  assert.equal((await moved()).filter(({ operation, amount }) => operation && amount).length, 500)
})

/** The assets of a person, with what quotes them, by name. */
const assetsOf = async ({ userId }: Context) =>
  [
    ...(await db()<{ name: string; reference: string | null }[]>`
      select a.name, i.price_source_ref as reference
      from investments.asset a left join market.instrument i on i.id = a.instrument_id
      where a.user_id = ${userId} order by a.name
    `),
  ].map(({ name, reference }) => [name, reference])

test('an asset found on a market is declared with its first operation, once for all its lines', async () => {
  const operations = await record(
    purchase({ asset: found('WRLD.PA', 'World') }),
    purchase({ asset: found('ACME', 'Acme') }),
    purchase({ asset: found('WRLD.PA', 'World again'), type: 'sell', quantity: '4', amount: '500' }),
    fee(),
  )
  const [world, acme, soldWorld, charged] = operations.map(({ assetId }) => assetId)
  assert.equal(soldWorld, world)
  assert.notEqual(acme, world)
  assert.equal(charged, null)
  const listed = [
    ['Acme', 'ACME'],
    ['House share', null],
    ['World', 'WRLD.PA'],
  ]
  assert.deepEqual(await assetsOf(person), listed)

  // Found again, it is the asset already held.
  const again = await recordOne(purchase({ asset: found('WRLD.PA', 'Something else') }))
  assert.equal(again.assetId, world)
  assert.deepEqual(await assetsOf(person), listed)
})

test('whatever a purchase is refused for, the asset it found is not left behind', async () => {
  const closed = (await createAccount(person, { name: 'Closed', behavior: 'investment' })).id
  await closeAccount(person, { id: closed })
  const yens = (await createAccount(person, { name: 'Yens', behavior: 'investment' })).id
  await db()`update ledger.account set currency = 'JPY' where id = ${yens}`
  const asset = found('WRLD.PA', 'World')
  const refused: [RefusalCode, Partial<Line>][] = [
    ['account_not_found', { accountId: NOBODY }],
    ['not_an_investment_account', { accountId: checking }],
    ['account_closed', { accountId: closed }],
    ['amount_or_unit_price', { unitPrice: '100' }],
    ['needs_quantity', { quantity: undefined, amount: undefined, unitPrice: '100' }],
    ['needs_quantity', { quantity: undefined }],
    ['needs_quantity', { quantity: '0' }],
    ['needs_quantity', { quantity: '0.000000001' }],
    ['needs_quantity', { quantity: '1000000000000' }],
    ['bad_amount', { amount: undefined }],
    ['bad_amount', { amount: '-1' }],
    ['bad_amount', { amount: 'ten' }],
    ['bad_amount', { amount: '0.004' }],
    ['bad_amount', { amount: '10000000000' }],
    ['unexpected_quantity', { type: 'dividend' }],
    ['oversold', { type: 'sell' }],
    ['bad_day', { operatedOn: '2026-02-30' }],
    ['invalid_input', { type: 'gift' as 'buy' }],
    ['asset_exists', { asset: found('WRLD.PA', 'house SHARE') }],
    // The ledger refuses it, once the operation is written: nothing is left of it in yens.
    ['bad_amount', { accountId: yens, amount: '0.4' }],
  ]
  for (const [code, said] of refused) {
    await refusedWhole(code, () => record(purchase({ asset, ...said })))
    await refusedWhole(code, () => record(fee(), purchase({ asset, ...said })))
  }
  await refusedWhole('needs_asset', () => record(purchase({ asset }), purchase({ asset: undefined })))
  await refusedWhole('asset_not_found', () =>
    record(purchase({ asset }), purchase({ asset: { id: NOBODY } })),
  )
  // A later one whose name is taken takes the earlier one away with it.
  await refusedWhole('asset_exists', () =>
    record(purchase({ asset }), purchase({ asset: found('ZZZZ', 'House share') })),
  )
  assert.deepEqual(await assetsOf(person), [['House share', null]])
  // Nothing was wrong with the asset itself.
  await record(purchase({ asset }))
})

test('nothing of someone else can be named, whatever the gesture', async () => {
  const mine = await recordOne(purchase())
  const theirs = (await createAccount(stranger, { name: 'Theirs', behavior: 'investment' })).id
  const asset = found('WRLD.PA')
  await refusedWhole('account_not_found', () => recordOperations(stranger, { operations: [fee()] }))
  await refusedWhole('account_not_found', () =>
    recordOperations(stranger, { operations: [fee({ accountId: theirs }), purchase({ asset })] }),
  )
  await refusedWhole('asset_not_found', () =>
    recordOperations(stranger, { operations: [purchase({ accountId: theirs })] }),
  )
  await refusedWhole('operation_not_found', () => correctOperation(stranger, { id: mine.id, amount: '1' }))
  await refusedWhole('operation_not_found', () => deleteOperation(stranger, { id: mine.id }))
  await refusedWhole('account_not_found', () => correctOperation(person, { id: mine.id, accountId: theirs }))
})

/** Comes back once that many connections to this database wait for a lock. */
async function waiting(wanted: number): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<{ waits: number }[]>`
      select count(*)::int as waits from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row!.waits >= wanted) return
  }
  assert.fail(`fewer than ${wanted} waited`)
}

/**
 * Two people, or one in two tabs, declare the same two instruments, each in its own
 * order. Both are stopped once they hold their first instrument: the names of the assets
 * are being taken. What one of them holds is then what the other needs next, unless both
 * started with the same.
 */
for (const who of ['the same person', 'someone else'])
  for (const known of [false, true])
    test(`${who} may declare the same ${known ? 'known' : 'new'} instruments at once, in the opposite order`, async () => {
      if (known)
        await db()`
          insert into market.instrument (kind, price_source, price_source_ref, name)
          values ('fund', 'yahoo', 'AAA', 'AAA'), ('fund', 'yahoo', 'BBB', 'BBB')
        `
      const second = who === 'the same person' ? person : stranger
      const theirs = (await createAccount(second, { name: 'Theirs', behavior: 'investment' })).id
      const names = ['One', 'Two']
      const [one, two] = [found('AAA', 'One'), found('BBB', 'Two')]

      const both: ReturnType<typeof recordOperations>[] = []
      await inTransaction(async (tx) => {
        for (const userId of new Set([person.userId, second.userId]))
          for (const name of names)
            await tx`insert into investments.asset (user_id, name, nature) values (${userId}, ${name}, 'other')`
        const inOrder = [purchase({ asset: one }), purchase({ asset: two })]
        const reversed = [two, one].map((asset) => purchase({ asset, accountId: theirs }))
        both.push(recordOperations(person, { operations: inOrder }))
        both.push(recordOperations(second, { operations: reversed }))
        // They are waited for below: until then, a failure is nobody's.
        for (const gesture of both) gesture.catch(() => {})
        await waiting(2)
        await tx`delete from investments.asset where name in ${tx(names)}`
      })

      const [ids, reversedIds] = (await Promise.all(both)).map(({ operations }) =>
        operations.map(({ assetId }) => assetId),
      )
      const declared = [
        ['One', 'AAA'],
        ['Two', 'BBB'],
      ]
      assert.deepEqual(await assetsOf(person), [['House share', null], ...declared])
      if (second === person) assert.deepEqual(reversedIds?.toReversed(), ids)
      else assert.deepEqual(await assetsOf(stranger), declared)
      assert.equal((await db()`select from market.instrument`).length, 2)
      assert.equal((await moved()).filter(({ operation, amount }) => operation && amount).length, 4)
    })
