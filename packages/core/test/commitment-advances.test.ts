import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { listWithProgress } from '@abacus/commitments'
import type { CalendarDate } from '@abacus/platform'
import { db } from '../src/db/client.ts'
import { advancesOn } from '../src/services/commitmentAdvances.ts'
import { createFinancing, createSubscription } from './commitments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const TODAY = '2026-03-15' as CalendarDate

async function fixture() {
  const user = await seedUser()
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const shop = await createActor(user, { name: 'Shop' })
  const friend = await createActor(user, { name: 'Friend' })
  const parent = await createActor(user, { name: 'Parent' })
  const subscription = (label: string, amount: number, shares: [string, number][], periodCount = 1) =>
    createSubscription(user, {
      label,
      amount,
      actorId: shop.id,
      accountId: account.id,
      periodUnit: 'month',
      periodCount,
      firstDueOn: '2026-04-01',
      refundShares: shares.map(([debtorActorId, owed]) => ({ debtorActorId, amount: owed })),
    })
  const advances = async (on = TODAY) => {
    const listed = await listWithProgress(db(), user, { on, activeOnly: false })
    return { listed, ...(await advancesOn(db(), user, listed, on)) }
  }
  return { user, account, shop, friend, parent, subscription, advances }
}

test('a reserve covers a financing nobody owes anything of', async () => {
  const { user, account, shop, parent, advances } = await fixture()
  const sofa = await createFinancing(user, {
    label: 'Sofa',
    actorId: shop.id,
    accountId: account.id,
    installmentsTotal: 2,
    totalAmount: 200,
    firstDueOn: '2026-04-01',
  })
  await declareMovement(user, {
    happenedOn: '2026-03-01',
    amount: 60,
    sourceActorId: parent.id,
    targetAccountId: account.id,
    reservesCommitmentId: sofa.id,
  })

  const { reserve, coverage } = (await advances()).byId.get(sofa.id)!
  assert.deepEqual(reserve, {
    commitmentId: sofa.id,
    received: '60.00',
    drawn: '0.00',
    remaining: '60.00',
    releasedOn: null,
  })
  assert.deepEqual(coverage, { covered: '0.00', ahead: '60.00', refunds: null })
})
