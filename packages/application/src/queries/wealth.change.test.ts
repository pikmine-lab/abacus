import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { declareAsset, recordOperations } from '@abacus/core/services/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  contextFor,
  createAccount,
  dailyBalance,
  declareMovement,
  Refusal,
  type RefusalCode,
  wealthChange,
} from '../index.ts'
import { assertSameQueryCount } from '../query-count.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('buying a holding, then selling it, does not change what the wealth gained', async () => {
  const me = await contextFor('first')
  const checking = await createAccount(me, {
    name: 'Checking',
    behavior: 'payment',
    openingBalance: '5000',
    openedOn: '2026-01-01',
  })
  const broker = await createAccount(me, { name: 'Broker', behavior: 'investment' })
  const asset = await declareAsset('first', { name: 'World' })
  const move = (happenedOn: string, amount: string, rest: object) =>
    declareMovement(me, { happenedOn, amount, targetAccountId: checking.id, ...rest })
  await move('2026-01-05', '200', { sourceActor: { name: 'Employer', create: true } })
  await move('2026-01-10', '3000', { sourceAccountId: checking.id, targetAccountId: broker.id })

  const month = { from: '2026-01-01', to: '2026-01-31' }
  const gained = { amount: '200.00', currency: 'EUR' }
  assert.deepEqual(await wealthChange(me, month), gained)

  const operate = (type: 'buy' | 'sell', operatedOn: string, quantity: number, amount: number) =>
    recordOperations('first', [
      { accountId: broker.id, assetId: asset.id, type, operatedOn, quantity, amount },
    ])
  await operate('buy', '2026-01-11', 10, 3000)
  assert.deepEqual(await wealthChange(me, month), gained)
  await operate('sell', '2026-01-20', 4, 1500)
  assert.deepEqual(await wealthChange(me, month), gained)

  // The curve of the account keeps saying what its cash did.
  const curve = await dailyBalance(me, { accountId: broker.id, ...month })
  assert.equal(curve.at(-1)?.balance.amount, '1500.00')
})

test('a day that does not exist is refused, and so is a missing one', async () => {
  const me = await contextFor('first')
  await assert.rejects(wealthChange(me, { from: '2026-02-01', to: '2026-02-30' }), refusal('bad_day'))
  await assert.rejects(wealthChange(me, { from: '2026-02-01' } as never), refusal('invalid_input'))
})

test('it is read in the same number of queries however many accounts there are', async () => {
  const me = await contextFor('first')
  await assertSameQueryCount(
    () => wealthChange(me, { from: '2026-01-31', to: '2026-02-28' }),
    async (from, to) => {
      await db()`
        insert into ledger.account (user_id, name, behavior, opening_balance, opened_on)
        select 'first', 'Account ' || n, 'payment', n, '2026-02-01'
        from generate_series(${from}::int, ${to}::int) n
      `
    },
  )
})
