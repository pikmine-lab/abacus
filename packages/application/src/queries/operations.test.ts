import assert from 'node:assert/strict'
import { after, beforeEach, mock, test } from 'node:test'
import { declareAsset, type OperationSaid, recordOperations } from '@abacus/investments'
import { type CalendarDate, closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { settleCash } from '../gestures/operation.shared.ts'
import { type Context, contextFor, createAccount, operations, Refusal, type RefusalCode } from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'
import { OPERATION_SORTS } from '../vocabulary.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

const day = (text: string) => text as CalendarDate

/** What a person trades on, and a way to record it. */
async function trader(id: string) {
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
  `
  const context = await contextFor(id)
  const account = async (name: string) =>
    (await createAccount(context, { name, behavior: 'investment', openingBalance: '0' })).id
  const asset = (name: string) =>
    inTransaction(async (tx) => (await declareAsset(tx, id, { name, nature: 'fund' })).id)
  const record = (said: OperationSaid[]) =>
    inTransaction(async (tx) => {
      const { operations, cash } = await recordOperations(tx, id, said)
      await settleCash(tx, id, cash)
      return operations.map((operation) => operation.id)
    })
  return {
    ...{ context, record },
    ...{ broker: await account('Broker'), savings: await account('Savings fund') },
    ...{ fund: await asset('Fund'), house: await asset('House') },
  }
}

let first: Awaited<ReturnType<typeof trader>>
let second: Awaited<ReturnType<typeof trader>>
let me: Context

beforeEach(async () => {
  await empty()
  first = await trader('first')
  second = await trader('second')
  me = first.context
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const buy = ({ broker, fund }: { broker: string; fund: string }, amount: string, on = '2026-03-10') => ({
  ...{ accountId: broker, assetId: fund, type: 'buy' as const, quantity: '1' },
  ...{ amount, operatedOn: day(on) },
})

const amounts = ({ operations: page }: Awaited<ReturnType<typeof operations>>) =>
  page.map(({ amount }) => Number(amount.amount))
const down = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i)

test('an operation says all that was recorded of it', async () => {
  const { broker, fund, record } = first
  const [bought, fee] = await record([
    { ...buy(first, '100.5'), quantity: '2.5', note: 'first one' },
    { accountId: broker, type: 'fee', amount: '3', operatedOn: day('2026-03-09') },
  ])
  const [movement] = await db()<[{ id: string }]>`
    insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_account_id)
    values ('first', '2026-03-10', 100.5, ${first.savings}, ${broker}) returning id
  `
  await db()`update investments.investment_operation set movement_id = ${movement.id} where id = ${bought!}`

  assert.deepEqual(await operations(me, {}), {
    operations: [
      {
        ...{ id: bought, accountId: broker, assetId: fund, type: 'buy', quantity: '2.50000000' },
        amount: { amount: '100.50', currency: 'EUR' },
        ...{ operatedOn: '2026-03-10', note: 'first one', movementId: movement.id },
      },
      {
        ...{ id: fee, accountId: broker, assetId: null, type: 'fee', quantity: null },
        amount: { amount: '3.00', currency: 'EUR' },
        ...{ operatedOn: '2026-03-09', note: null, movementId: null },
      },
    ],
    next: null,
  })
})

test('they come a hundred at a time, the last recorded first, those to come included', async () => {
  await first.record(Array.from({ length: 101 }, (_, n) => buy(first, String(n + 1))))
  await first.record([buy(first, '999', '2999-01-01')])
  const page = await operations(me, {})
  assert.deepEqual(amounts(page), [999, ...down(101, 3)])
  const rest = await operations(me, { after: page.next ?? assert.fail('no next') })
  assert.deepEqual([amounts(rest), rest.next], [[2, 1], null])
})

test('every order reads each operation once, a page after the other, both ways', async () => {
  const { broker, savings, fund, house, record } = first
  const on = ['2026-03-10', '2026-03-11', '2026-03-10']
  const recorded = await record(
    Array.from({ length: 24 }, (_, n): OperationSaid => {
      const said = {
        accountId: n % 2 ? broker : savings,
        amount: String(1 + (n % 5)),
        operatedOn: day(on[n % 3]!),
      }
      if (n % 4 === 3) return { ...said, type: 'fee' }
      return { ...said, type: 'buy', assetId: n % 3 ? fund : house, quantity: String(1 + (n % 2)) }
    }),
  )
  for (const field of Object.keys(OPERATION_SORTS) as (keyof typeof OPERATION_SORTS)[])
    for (const direction of ['asc', 'desc'] as const) {
      const sort = { field, direction }
      const whole = await operations(me, { sort })
      const read: typeof whole.operations = []
      for (let after: string | undefined; ; ) {
        const page = await operations(me, { sort, limit: 7, ...(after && { after }) })
        read.push(...page.operations)
        if (!page.next) break
        after = page.next
      }
      assert.deepEqual(read, whole.operations, `${field} ${direction}`)
      assert.deepEqual(read.map(({ id }) => id).sort(), [...recorded].sort(), `${field} ${direction}`)
    }
  const biggest = await operations(me, { sort: { field: 'amount', direction: 'desc' }, limit: 2 })
  assert.deepEqual(amounts(biggest), [5, 5])
})

test('an account, an asset, or both, page after page', async () => {
  const { broker, savings, fund, house, record } = first
  const places = [
    [broker, fund],
    [broker, house],
    [savings, fund],
    [savings, house],
  ] as const
  await record(
    [1, 2, 3].flatMap((round) =>
      places.map(([accountId, assetId], n) => ({
        ...buy(first, String(round * 10 + n)),
        ...{ accountId, assetId },
      })),
    ),
  )
  const read = async (filters: Parameters<typeof operations>[1]) => {
    const page = await operations(me, { ...filters, limit: 2 })
    const found = amounts(page)
    for (let { next } = page; next; ) {
      const following = await operations(me, { ...filters, limit: 2, after: next })
      found.push(...amounts(following))
      next = following.next
    }
    return found
  }
  assert.deepEqual(await read({ accountId: broker }), [31, 30, 21, 20, 11, 10])
  assert.deepEqual(await read({ assetId: house }), [33, 31, 23, 21, 13, 11])
  assert.deepEqual(await read({ accountId: savings, assetId: fund }), [32, 22, 12])
})

test('an account or an asset of someone else selects nothing, as one that does not exist', async () => {
  await first.record([buy(first, '10')])
  await second.record([buy(second, '20')])
  const nobody = '00000000-0000-4000-8000-000000000000'
  const nothing = { operations: [], next: null }
  for (const filters of [
    { accountId: second.broker },
    { assetId: second.fund },
    { accountId: second.broker, assetId: second.fund },
    { accountId: first.broker, assetId: second.fund },
    { accountId: second.broker, assetId: first.fund },
    { accountId: nobody },
    { assetId: nobody },
  ])
    assert.deepEqual(await operations(me, filters), nothing, JSON.stringify(filters))
  assert.deepEqual(amounts(await operations(me, {})), [10])
  assert.deepEqual(amounts(await operations(second.context, {})), [20])
})

test('a cursor no page gave, or gave for another order, is refused', async () => {
  await first.record([buy(first, '1'), buy(first, '2')])
  const next = (await operations(me, { limit: 1 })).next ?? assert.fail('no next')
  const altered = (next[9] === 'A' ? 'B' : 'A') + next.slice(1)
  for (const after of [
    '',
    'x',
    'yesterday',
    next.slice(1),
    next.slice(0, -1),
    `${next}A`,
    altered,
    'x'.repeat(2 ** 20 + 1),
  ])
    await assert.rejects(operations(me, { after }), refusal('bad_cursor'), after.slice(0, 20))
  await assert.rejects(
    operations(me, { after: next, sort: { field: 'amount', direction: 'desc' } }),
    refusal('bad_cursor'),
  )
  await assert.rejects(
    operations(me, { after: next, sort: { field: 'date', direction: 'asc' } }),
    refusal('bad_cursor'),
  )
})

test('the cursor of someone else reads on in the list of who asks, and shows nothing else', async () => {
  await first.record([buy(first, '1'), buy(first, '2')])
  await second.record([buy(second, '30'), buy(second, '40')])
  const next = (await operations(second.context, { limit: 1 })).next ?? assert.fail('no next')
  assert.deepEqual(amounts(await operations(me, { after: next })), [2, 1])
})

test('the name an asset had before its length was bounded makes a cursor too', async () => {
  // An older version took a name of any length: this one is long, and compresses enough for the index on the names.
  await db()`update investments.asset set name = ${'é'.repeat(100_000)} where id = ${first.house}`
  await first.record([1, 2].map((n) => ({ ...buy(first, String(n)), assetId: first.house })))
  const sort = { field: 'asset', direction: 'asc' } as const
  const page = await operations(me, { sort, limit: 1 })
  assert.deepEqual(amounts(await operations(me, { sort, after: page.next ?? assert.fail('no next') })), [1])
})

test('a page of no size, or of too many, and an unknown order are refused', async () => {
  for (const input of [
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
    { sort: { field: 'note', direction: 'asc' } },
    { sort: { field: 'date', direction: 'up' } },
    { accountId: 'mine' },
    { assetId: 'mine' },
  ])
    await assert.rejects(operations(me, input as never), refusal('invalid_input'), JSON.stringify(input))
})

test('no source is asked, even for a quoted asset without a price', async () => {
  const { mock: asked } = mock.method(globalThis, 'fetch', async () => assert.fail('a source was asked'))
  await db()`
    with quoted as (
      insert into market.instrument (kind, price_source, price_source_ref, name)
      values ('fund', 'yahoo', 'OPERATIONS.PA', 'Fund') returning id
    )
    update investments.asset set nature = null, instrument_id = (select id from quoted) where id = ${first.fund}
  `
  await first.record([buy(first, '1')])
  assert.deepEqual(amounts(await operations(me, {})), [1])
  assert.equal(asked.callCount(), 0)
  mock.reset()
  await empty()
  await db()`delete from market.instrument`
})

test('they are read in the same number of queries however many there are', async () => {
  const add = async (from: number, to: number) => {
    await db()`
      with assets as (
        insert into investments.asset (user_id, name, nature)
        select 'first', 'Asset ' || n, 'fund' from generate_series(${from}::int, ${to}::int) n returning id
      ), accounts as (
        insert into ledger.account (user_id, name, behavior)
        select 'first', 'Account ' || n, 'investment' from generate_series(${from}::int, ${to}::int) n returning id
      )
      insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
      select 'first', a.id, s.id, 'buy', 1, 1, date '2026-01-01' from
        (select id, row_number() over () as n from accounts) a join
        (select id, row_number() over () as n from assets) s using (n)
    `
  }
  await assertSameQueryCount(
    () => operations(me, { limit: 500, sort: { field: 'asset', direction: 'asc' } }),
    add,
  )
})
