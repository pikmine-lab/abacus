import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import { today } from '../src/domain/period.ts'
import {
  createSubscription,
  listCommitments,
  listCommitmentsWithProgress,
  monthlyEquivalentEur,
} from '../src/services/commitments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

/** A USD/EUR history whose latest close covers today, at a fixed rate. */
function stubHistory(rate = '0.85') {
  const calls: string[] = []
  return {
    calls,
    history: async (_source: string, reference: string) => {
      calls.push(reference)
      return [{ quotedOn: today(), price: rate }]
    },
  }
}

async function seedLedger() {
  const user = await seedUser()
  const checking = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const saas = await createActor(user, { name: 'SaaS Inc' })
  return { user, checking, saas }
}

test('forecast sums convert at the latest rate; the amount stays as billed', async () => {
  const { user, checking, saas } = await seedLedger()
  const { history } = stubHistory('0.9')
  await createSubscription(
    user,
    {
      label: 'US SaaS',
      actorId: saas.id,
      accountId: checking.id,
      amount: 10,
      currency: 'USD',
      periodUnit: 'month',
      firstDueOn: today(),
    },
    history,
  )

  const [commitment] = await listCommitmentsWithProgress(user, true, history)
  assert.equal(commitment?.amount, '10.00')
  assert.equal(commitment?.amountEur, '9.00')
  assert.equal(monthlyEquivalentEur(commitment!), 9)
})

test('a source down for weeks leaves the euros of a commitment at the last rate known', async () => {
  const { user, checking, saas } = await seedLedger()
  const { history } = stubHistory('0.85')
  await createSubscription(
    user,
    {
      label: 'US SaaS',
      actorId: saas.id,
      accountId: checking.id,
      amount: 10,
      currency: 'USD',
      periodUnit: 'month',
      firstDueOn: today(),
    },
    history,
  )
  await db()`update market.instrument_price set quoted_on = quoted_on - 30`

  const down = async () => {
    throw new Error('the source is down')
  }
  const [commitment] = await listCommitments(user, true, down)
  assert.equal(commitment?.amountEur, '8.50')
})
