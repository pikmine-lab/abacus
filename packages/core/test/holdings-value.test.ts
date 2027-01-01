import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, mock, test } from 'node:test'
import { setTimeZone } from '@abacus/identity'
import { db } from '../src/db/client.ts'
import { holdingsValue } from '../src/services/investments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount } from './ledger.ts'

/** Already November 1st in Auckland, still October 31st in New York. */
const NOW = Date.parse('2026-10-31T23:30:00Z')

before(setupDb)
beforeEach(async () => {
  await truncateAll()
  mock.timers.enable({ apis: ['Date'], now: NOW })
})
afterEach(() => mock.timers.reset())
after(teardownDb)

/** An asset priced by hand, or that has no price, bought on each of these accounts. */
async function bought(
  user: string,
  name: string,
  price: string | null,
  purchases: { accountId: string; quantity: string; on: string }[],
) {
  const [asset] = await db()<{ id: string }[]>`
    insert into investments.asset (user_id, name, nature, manual_price, manual_priced_on)
    values (${user}, ${name}, 'other', ${price}, ${price && '2026-10-01'}) returning id`
  for (const { accountId, quantity, on } of purchases)
    await db()`
      insert into investments.investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
      values (${user}, ${accountId}, ${asset!.id}, 'buy', ${quantity}, 10, ${on})`
}

test('the holdings are worth what their lines add up to, and an asset without a price is counted once', async () => {
  const user = await seedUser()
  assert.deepEqual(await holdingsValue(user), { value: 0, unpriced: 0 })
  const [pea, broker] = [
    (await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })).id,
    (await createAccount({ userId: user, name: 'CTO', behavior: 'investment' })).id,
  ]
  const on = '2026-10-02'
  // 3.335 on each account: 3.34 twice, and not the 6.67 of both together.
  await bought(user, 'Fund', '10', [
    { accountId: pea, quantity: '0.3335', on },
    { accountId: broker, quantity: '0.3335', on },
  ])
  await bought(user, 'House', null, [
    { accountId: pea, quantity: '1', on },
    { accountId: broker, quantity: '1', on },
  ])
  assert.deepEqual(await holdingsValue(user), { value: 6.68, unpriced: 1 })
})

test('a purchase to come is worth something from its day on, where the person lives', async () => {
  const user = await seedUser()
  const { id: accountId } = await createAccount({ userId: user, name: 'PEA', behavior: 'investment' })
  await bought(user, 'Fund', '10', [
    { accountId, quantity: '1', on: '2026-10-31' },
    { accountId, quantity: '2', on: '2026-11-01' },
  ])
  await setTimeZone(db(), user, 'America/New_York')
  assert.deepEqual(await holdingsValue(user), { value: 10, unpriced: 0 })
  await setTimeZone(db(), user, 'Pacific/Auckland')
  assert.deepEqual(await holdingsValue(user), { value: 30, unpriced: 0 })
})
