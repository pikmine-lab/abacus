import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { closeActivity, createActivity } from '../src/services/catalog.ts'
import { commitmentLinksOf, linkCommitment } from '../src/services/commitmentLinks.ts'
import {
  confirmNextOccurrence,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  financingSchedule,
  reviseSchedule,
  skipNextOccurrence,
} from '../src/services/commitments.ts'
import { declareAsset } from '../src/services/investments.ts'
import { correctMovement } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement, deleteMovement } from './ledger.ts'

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
  const plan = await createInvestmentPlan(user, {
    ...monthly,
    label: 'House',
    targetAccountId: broker.id,
    assetId: asset.id,
    amount: 50,
  })
  return { user, account, shop, activity, asset, subscription, financing, plan }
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

test('a closed activity is taken by the commitment, and refused by its later occurrences', async () => {
  const f = await fixture()
  await closeActivity(f.user, f.activity.id, '2025-12-31')
  await linkCommitment(db(), f.user, f.subscription.id, { activityId: f.activity.id })
  await assert.rejects(confirmNextOccurrence(f.user, f.subscription.id), refused('activity_closed'))
  assert.deepEqual(await links(), [])
})

/** Every movement tied to a commitment, on its own row or in the table of the payments, with what each says. */
const links = async () => [
  ...(await db()`
    select coalesce(m.id, p.movement_id) as movement, m.commitment_id as on_movement, p.commitment_id as on_payment
    from movement m full join commitments.payment p on p.movement_id = m.id
    where m.commitment_id is not null or p.commitment_id is not null
    order by m.happened_on, m.id
  `),
]
const link = (movement: string, commitment: string) => ({
  movement,
  onMovement: commitment,
  onPayment: commitment,
})

test('an occurrence confirmed is tied in both places, whatever the kind of commitment', async () => {
  const f = await fixture()
  const confirmed = async (id: string, happenedOn: string, quantity?: number) =>
    link(
      (await confirmNextOccurrence(f.user, id, { happenedOn, ...(quantity && { quantity }) })).movement.id,
      id,
    )
  assert.deepEqual(
    [
      await confirmed(f.subscription.id, '2026-01-10'),
      await confirmed(f.financing.id, '2026-01-11'),
      await confirmed(f.plan.id, '2026-01-12', 1),
    ],
    await links(),
  )
})

test('an occurrence skipped or refused, and a movement of its own, tie nothing', async () => {
  const f = await fixture()
  await skipNextOccurrence(f.user, f.subscription.id)
  await assert.rejects(confirmNextOccurrence(f.user, f.plan.id), refused('needs_quantity'))
  await declareMovement(f.user, {
    happenedOn: '2026-01-10',
    amount: 900,
    sourceAccountId: f.account.id,
    targetActorId: f.shop.id,
  })
  assert.deepEqual(await links(), [])
})

test('a correction keeps the link in both places, and a deletion takes both away', async () => {
  const f = await fixture()
  const { movement: rent } = await confirmNextOccurrence(f.user, f.subscription.id)
  const { movement: sofa } = await confirmNextOccurrence(f.user, f.financing.id, { happenedOn: '2026-01-11' })
  await correctMovement(f.user, rent.id, { amount: 910 })
  await correctMovement(f.user, sofa.id, { amount: 90 })
  assert.deepEqual(await links(), [link(rent.id, f.subscription.id), link(sofa.id, f.financing.id)])

  await deleteMovement(f.user, sofa.id)
  assert.deepEqual(await links(), [link(rent.id, f.subscription.id)])
  const [first] = await financingSchedule(f.user, f.financing.id)
  assert.deepEqual([first?.amount, first?.movementId], ['90.00', null])
  await deleteMovement(f.user, rent.id)
  assert.deepEqual(await links(), [])
})

test('a schedule revised keeps the links of the paid lines it keeps, and only those', async () => {
  const f = await fixture()
  const { movement: first } = await confirmNextOccurrence(f.user, f.financing.id)
  await confirmNextOccurrence(f.user, f.financing.id)
  const [kept, , last] = await financingSchedule(f.user, f.financing.id)
  await reviseSchedule(f.user, f.financing.id, [
    { id: kept!.id, dueOn: '2026-01-15', amount: 120 },
    { id: last!.id, dueOn: last!.dueOn, amount: 180 },
  ])
  assert.deepEqual(await links(), [link(first.id, f.financing.id)])
})
