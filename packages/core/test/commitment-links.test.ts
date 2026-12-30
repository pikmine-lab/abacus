import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { closeActivity, createActivity } from '../src/services/catalog.ts'
import { commitmentLinksOf, linkCommitment } from '../src/services/commitmentLinks.ts'
import { declareAsset } from '../src/services/investments.ts'
import { createFinancing, createPlan, createSubscription } from './commitments.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

/** One commitment of each kind, and an activity and an asset to tie to them. */
async function fixture(as?: string) {
  const user = await seedUser(as)
  const account = await createAccount({ userId: user, name: 'Everyday', behavior: 'payment' })
  const broker = await createAccount({ userId: user, name: 'Broker', behavior: 'investment' })
  const shop = await createActor(user, { name: 'Shop' })
  const activity = await createActivity(user, { name: 'Studio', kind: 'business', startedOn: '2025-01-01' })
  const asset = await declareAsset(user, { name: 'House share' })
  const monthly = { accountId: account.id, periodUnit: 'month' as const, firstDueOn: '2026-01-10' }
  const subscription = await createSubscription(user, {
    ...monthly,
    label: 'Rent',
    actorId: shop.id,
    amount: 900,
  })
  const financing = await createFinancing(user, {
    ...monthly,
    label: 'Sofa',
    actorId: shop.id,
    totalAmount: 300,
    installmentsTotal: 3,
  })
  const plan = await createPlan(user, {
    ...monthly,
    label: 'House',
    targetAccountId: broker.id,
    assetId: asset.id,
    amount: 50,
  })
  return { user, activity, asset, subscription, financing, plan }
}

const refused = (code: string) => (e: DomainError) => e.code === code

test('a commitment takes an activity and an asset, and keeps what is not said', async () => {
  const f = await fixture()
  const linksOf = async (id: string) => (await commitmentLinksOf(db(), f.user)).get(id)
  assert.deepEqual(await linksOf(f.plan.id), { activityId: null, assetId: f.asset.id })

  await linkCommitment(db(), f.user, f.plan.id, { activityId: f.activity.id })
  assert.deepEqual(await linksOf(f.plan.id), { activityId: f.activity.id, assetId: f.asset.id })
  const other = await declareAsset(f.user, { name: 'Forest share' })
  await linkCommitment(db(), f.user, f.plan.id, { assetId: other.id })
  assert.deepEqual(await linksOf(f.plan.id), { activityId: f.activity.id, assetId: other.id })
  await linkCommitment(db(), f.user, f.plan.id, {})
  await linkCommitment(db(), f.user, f.plan.id, { activityId: null })
  assert.deepEqual(await linksOf(f.plan.id), { activityId: null, assetId: other.id })
})

test('what belongs to someone else is tied to nothing, and refused as what does not exist', async () => {
  const f = await fixture()
  const s = await fixture('user-2')
  const missing = '00000000-0000-4000-8000-000000000000'
  for (const activityId of [s.activity.id, missing])
    await assert.rejects(
      linkCommitment(db(), f.user, f.subscription.id, { activityId }),
      refused('activity_not_found'),
    )
  for (const assetId of [s.asset.id, missing])
    await assert.rejects(linkCommitment(db(), f.user, f.plan.id, { assetId }), refused('asset_not_found'))
  for (const id of [s.subscription.id, missing])
    await assert.rejects(
      linkCommitment(db(), f.user, id, { activityId: f.activity.id }),
      refused('commitment_not_found'),
    )
  const theirs = await commitmentLinksOf(db(), s.user)
  assert.deepEqual(theirs.get(s.subscription.id), { activityId: null, assetId: null })
})

test('the links are read for the commitments asked for, the owner’s alone', async () => {
  const f = await fixture()
  const s = await fixture('user-2')
  assert.equal((await commitmentLinksOf(db(), f.user)).size, 3)
  assert.equal((await commitmentLinksOf(db(), f.user, [])).size, 0)
  const asked = await commitmentLinksOf(db(), f.user, [f.plan.id, s.plan.id])
  assert.deepEqual([...asked.keys()], [f.plan.id])
})

test('a closed activity is taken by a commitment, which may outlive it', async () => {
  const f = await fixture()
  await closeActivity(f.user, f.activity.id, '2025-12-31')
  await linkCommitment(db(), f.user, f.subscription.id, { activityId: f.activity.id })
  const links = await commitmentLinksOf(db(), f.user, [f.subscription.id])
  assert.equal(links.get(f.subscription.id)?.activityId, f.activity.id)
})
