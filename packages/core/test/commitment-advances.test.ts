import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { listWithProgress } from '@abacus/commitments'
import type { CalendarDate } from '@abacus/platform'
import { db } from '../src/db/client.ts'
import { advancesOn } from '../src/services/commitmentAdvances.ts'
import { cancelCommitment, createFinancing, createSubscription } from '../src/services/commitments.ts'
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

test('what is expected back adds up the shares of each occurrence, over a month, on what still runs', async () => {
  const { user, friend, parent, subscription, advances } = await fixture()
  const phone = await subscription(
    'Phone',
    90,
    [
      [friend.id, 20],
      [parent.id, 40.5],
    ],
    3,
  )
  await subscription('Music', 10, [[friend.id, 5]])
  const alone = await subscription('Press', 30, [])
  const gone = await subscription('Gone', 30, [[friend.id, 15]])
  await cancelCommitment(user, gone.id, '2026-03-01')

  const { byId, monthlyExpectedBack } = await advances()
  assert.deepEqual([byId.get(phone.id)?.refundEur, byId.get(phone.id)?.monthlyRefundEur], ['60.50', '20.17'])
  assert.deepEqual(
    byId.get(phone.id)?.shares.map((share) => [share.debtorActorId, share.amount]),
    [
      [friend.id, '20.00'],
      [parent.id, '40.50'],
    ],
  )
  assert.deepEqual(byId.get(alone.id), {
    shares: [],
    refundEur: null,
    monthlyRefundEur: null,
    reserve: null,
    coverage: null,
  })
  assert.equal(byId.get(gone.id)?.monthlyRefundEur, '15.00')
  assert.equal(monthlyExpectedBack, '25.17')
})

test('a share in another currency is worth the last rate stored by the day asked for, and nothing without one', async () => {
  const { friend, subscription, advances } = await fixture()
  const { id } = await subscription('Cloud', 100, [[friend.id, 50]])
  await db()`update commitment set currency = 'CHF' where id = ${id}`
  const owed = async (on: string) => {
    const { byId, monthlyExpectedBack } = await advances(on as CalendarDate)
    return [byId.get(id)?.refundEur, byId.get(id)?.monthlyRefundEur, monthlyExpectedBack]
  }
  await db()`
    with pair as (
      insert into market.instrument (kind, price_source, price_source_ref, name, symbol, currency)
      values ('currency', 'yahoo', 'CHFEUR=X', 'CHF', 'CHF', 'EUR') returning id
    )
    insert into market.instrument_price (instrument_id, quoted_on, price)
    select id, day::date, price from pair, (values ('2026-03-10', 0.5), ('2026-03-20', 0.8)) v (day, price)
  `

  assert.deepEqual(await owed('2026-03-15'), ['25.00', '25.00', '25.00'])
  assert.deepEqual(await owed('2026-03-20'), ['40.00', '40.00', '40.00'])
  assert.deepEqual(await owed('2026-03-09'), [null, null, '0.00'])
})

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
