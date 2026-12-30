import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { DomainError } from '../src/domain/errors.ts'
import { createInvestmentPlan } from '../src/services/commitments.ts'
import { declareAsset, stopFollowing } from '../src/services/investments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const WORLD = {
  kind: 'security' as const,
  priceSource: 'yahoo' as const,
  priceSourceRef: 'CW8.PA',
  name: 'Amundi MSCI World',
}

/** A plan due today, its source account funded, and the asset it buys. */
async function setup() {
  const user = await seedUser()
  const cash = await createAccount({
    userId: user,
    name: 'Espèces courtier',
    behavior: 'payment',
    openingBalance: 500,
    openedOn: '2026-01-01',
  })
  const securities = await createAccount({ userId: user, name: 'Compte-titres', behavior: 'investment' })
  const world = await declareAsset(user, { name: 'World', instrument: WORLD })
  const plan = await createInvestmentPlan(user, {
    label: 'Versement World',
    accountId: cash.id,
    targetAccountId: securities.id,
    assetId: world.id,
    amount: 100,
    periodUnit: 'month',
    firstDueOn: '2026-02-02',
  })
  return { user, cash, securities, world, plan }
}

test('an asset a plan buys cannot be forgotten', async () => {
  const { user, world } = await setup()

  await assert.rejects(stopFollowing(user, world.id), (e: DomainError) => e.code === 'asset_has_plans')
})
