import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { openClaims } from '../src/services/advances.ts'
import { confirmNextOccurrence, createSubscription } from '../src/services/commitments.ts'
import { refundShare } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

async function fixture(user: string) {
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const transit = await createActor(user, { name: 'Transit' })
  const employer = await createActor(user, { name: 'Employer' })
  const pass = await createSubscription(user, {
    label: 'Transit pass',
    actorId: transit.id,
    accountId: account.id,
    amount: 80,
    periodUnit: 'month',
    firstDueOn: '2026-05-01',
    refundShares: [{ debtorActorId: employer.id, amount: 40 }],
  })
  return { account, transit, employer, pass }
}

/** The shares an occurrence was confirmed with, by debtor. */
async function sharesOn(user: string, movementId: string) {
  const claims = await openClaims(user)
  return claims
    .filter((c) => c.movement?.id === movementId)
    .map((c) => [c.share.debtorActorId, c.share.amount])
}

test('a confirmed occurrence of a partly refunded subscription is an advance on that share', async () => {
  const user = await seedUser()
  const { pass, employer, account } = await fixture(user)

  const { movement } = await confirmNextOccurrence(user, pass.id)

  assert.equal(movement.amount, '80.00')
  assert.deepEqual(await sharesOn(user, movement.id), [[employer.id, '40.00']])

  // The refund is the advance's own, nothing specific to a subscription.
  const [claim] = await openClaims(user)
  const refund = await refundShare(user, claim!.share.id)
  assert.equal(refund.amount, '40.00')
  assert.equal(refund.targetAccountId, account.id)
  assert.equal((await openClaims(user)).length, 0)
})
