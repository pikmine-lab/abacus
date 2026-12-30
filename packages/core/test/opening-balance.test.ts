import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { createAccount } from '../src/services/accounts.ts'
import {
  declareAsset,
  portfolio,
  recordOperations,
  setManualPrice,
  valuationHistory,
} from '../src/services/investments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

test('on an investment account the opening is cash put in, never performance', async () => {
  const user = await seedUser()
  const pea = await createAccount({
    userId: user,
    name: 'PEA',
    behavior: 'investment',
    openingBalance: 5000,
    openedOn: '2026-01-02',
  })
  const shares = await declareAsset(user, { name: 'Parts non cotées', nature: 'equity' })
  // A position already held is declared by its purchase, which spends the cash.
  await recordOperations(user, [
    {
      accountId: pea.id,
      assetId: shares.id,
      type: 'buy',
      operatedOn: '2026-01-03',
      quantity: 10,
      amount: 2000,
    },
  ])
  await setManualPrice(user, shares.id, 200, '2026-01-03')

  const [held] = await portfolio(user)
  assert.equal(held!.cash, '3000.00')
  assert.equal(held!.netContributions, '5000.00')
  // Cash 3000 plus 2000 of holdings, against 5000 put in: nothing made yet,
  // where an opening left out of the contributions would claim 5000 of gain.
  assert.equal(held!.value, '5000.00')
  assert.equal(held!.totalReturn, '0.00')

  // The curve says the same, both lines starting at the takeover.
  const history = await valuationHistory(user, '2026-01-03', '2026-01-03')
  assert.equal(history!.end.contributions, 5000)
  assert.equal(history!.end.performance, 0)
})

test('an opening dated ahead is neither cash nor money put in until its day', async () => {
  const user = await seedUser()
  await createAccount({
    userId: user,
    name: 'PEA',
    behavior: 'investment',
    openingBalance: 5000,
    openedOn: '2999-01-01',
  })
  const [held] = await portfolio(user)
  assert.equal(held!.cash, '0.00')
  assert.equal(held!.netContributions, '0.00')
  assert.equal(held!.totalReturn, '0.00')
})
