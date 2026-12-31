import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { openClaims } from '@abacus/core/services/advances'
import { createActivity } from '@abacus/core/services/catalog'
import { declareInvoice, listInvoices, settleInvoice } from '@abacus/core/services/invoices'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  createAccount,
  createActor,
  createSubscription,
  declareMovement,
  listActors,
  mergeActors,
  movements,
  Refusal,
  type RefusalCode,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('merging reassigns references and keeps the absorbed name as alias', async () => {
  const { userId } = person
  const freelance = await createActivity(userId, { name: 'Freelance' })
  const keep = await createActor(person, { name: 'ACME', activityId: freelance.id })
  const duplicate = await createActor(person, { name: 'ACME Corp' })
  const account = await createAccount(person, { name: 'Main', behavior: 'payment' })
  await declareMovement(person, {
    happenedOn: '2026-01-10',
    amount: '500',
    sourceActor: { id: duplicate.id },
    targetAccountId: account.id,
  })

  assert.deepEqual(await mergeActors(person, { keepId: keep.id, absorbedId: duplicate.id }), keep)

  const [movement] = (await movements(person, {})).movements
  assert.equal(movement?.sourceActorId, keep.id)
  assert.equal((await listActors(person, { name: 'ACME Corp' })).actors[0]?.id, keep.id)
})

test('the invoices of the absorbed actor follow, paid or not, with what was paid on them', async () => {
  const { userId } = person
  const activity = await createActivity(userId, { name: 'Freelance', kind: 'business' })
  const account = await createAccount(person, { name: 'Main', behavior: 'payment' })
  const keep = await createActor(person, { name: 'ACME' })
  const duplicate = await createActor(person, { name: 'ACME Corp' })
  const invoice = (issuedOn: string, baseAmount: number) =>
    declareInvoice(userId, { activityId: activity.id, actorId: duplicate.id, issuedOn, baseAmount })
  const paid = await invoice('2026-03-01', 1000)
  await invoice('2026-04-01', 300)
  await settleInvoice(userId, paid.id, { date: '2026-03-20', accountId: account.id })
  const before = await listInvoices(userId)

  await mergeActors(person, { keepId: keep.id, absorbedId: duplicate.id })

  assert.equal(before.length, 2)
  assert.deepEqual(
    await listInvoices(userId),
    before.map((each) => ({ ...each, actorId: keep.id })),
  )
  assert.deepEqual(
    (await movements(person, {})).movements.map((movement) => [movement.invoiceId, movement.sourceActorId]),
    [[paid.id, keep.id]],
  )
})

test('a refused merge moves nothing', async () => {
  const account = await createAccount(person, { name: 'Main', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  const keep = await createActor(person, { name: 'ACME' })
  const duplicate = await createActor(person, { name: 'ACME Corp' })
  // A third actor answers to the name the merge would keep as an alias.
  await createActor(person, { name: 'Holding', aliases: ['acme corp'] })
  await declareMovement(person, {
    happenedOn: '2026-03-01',
    amount: '90',
    sourceAccountId: account.id,
    targetActor: { id: shop.id },
    refundShares: [keep, duplicate].map(({ id }) => ({ debtor: { id }, amount: '30' })),
  })
  const left = async () => [
    await listActors(person, {}),
    [...(await db()`select debtor_actor_id from advance_share order by debtor_actor_id`)],
  ]
  const before = await left()

  await assert.rejects(
    mergeActors(person, { keepId: keep.id, absorbedId: duplicate.id }),
    refusal('merge_shares_overlap'),
  )
  await assert.rejects(
    mergeActors(person, { keepId: shop.id, absorbedId: duplicate.id }),
    refusal('alias_taken'),
  )
  await assert.rejects(mergeActors(person, { keepId: keep.id, absorbedId: keep.id }), refusal('merge_self'))
  assert.deepEqual(await left(), before)
})

test('someone else is neither kept nor absorbed', async () => {
  const mine = await createActor(person, { name: 'Alex' })
  const theirs = await createActor(await contextFor('second'), { name: 'Alexandre' })
  const account = await createAccount(person, { name: 'Main', behavior: 'payment' })
  await createSubscription(person, {
    label: 'Rent',
    actor: { id: mine.id },
    accountId: account.id,
    amount: '900',
    periodUnit: 'month',
    firstDueOn: '2026-03-01',
  })
  for (const input of [
    { keepId: mine.id, absorbedId: theirs.id },
    { keepId: theirs.id, absorbedId: mine.id },
    { keepId: '00000000-0000-4000-8000-000000000000', absorbedId: mine.id },
  ])
    await assert.rejects(mergeActors(person, input), refusal('actor_not_found'))
  assert.deepEqual(
    (await db()`select id from ledger.actor order by name`).map(({ id }) => id),
    [mine.id, theirs.id],
  )
})

test('a merge refused by the ledger leaves shares, commitments and invoices where they were', async () => {
  const { userId } = person
  const activity = await createActivity(userId, { name: 'Freelance', kind: 'business' })
  const account = await createAccount(person, { name: 'Main', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  const keep = await createActor(person, { name: 'ACME' })
  const duplicate = await createActor(person, { name: 'ACME Corp' })
  const holding = await createActor(person, { name: 'Holding', aliases: ['acme corp'] })
  await declareMovement(person, {
    happenedOn: '2026-03-01',
    amount: '90',
    sourceAccountId: account.id,
    targetActor: { id: shop.id },
    refundShares: [{ debtor: { id: duplicate.id }, amount: '30' }],
  })
  await createSubscription(person, {
    label: 'Hosting',
    actor: { id: duplicate.id },
    accountId: account.id,
    amount: '10',
    periodUnit: 'month',
    firstDueOn: '2026-04-01',
  })
  await declareInvoice(userId, {
    activityId: activity.id,
    actorId: duplicate.id,
    issuedOn: '2026-03-01',
    baseAmount: 1000,
  })
  const namedBy = async () => {
    const [ids] = await db()`
      select (select debtor_actor_id from advance_share) as share,
             (select actor_id from commitment) as commitment,
             (select actor_id from invoice) as invoice
    `
    return ids
  }

  await assert.rejects(
    mergeActors(person, { keepId: keep.id, absorbedId: duplicate.id }),
    refusal('alias_taken'),
  )
  assert.deepEqual(await namedBy(), {
    share: duplicate.id,
    commitment: duplicate.id,
    invoice: duplicate.id,
  })

  await mergeActors(person, { keepId: holding.id, absorbedId: duplicate.id })
  assert.deepEqual(await namedBy(), { share: holding.id, commitment: holding.id, invoice: holding.id })
})

test('two people owing on the same bill cannot be merged into one silently', async () => {
  const account = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const restaurant = await createActor(person, { name: 'Restaurant' })
  const lea = await createActor(person, { name: 'Lea' })
  const marc = await createActor(person, { name: 'Marc' })
  const sam = await createActor(person, { name: 'Sam' })
  const bill = (amount: string, debtors: { id: string }[], each: string) =>
    declareMovement(person, {
      happenedOn: '2026-10-05',
      amount,
      sourceAccountId: account.id,
      targetActor: { id: restaurant.id },
      refundShares: debtors.map(({ id }) => ({ debtor: { id }, amount: each })),
    })
  await bill('90', [lea, marc], '30')
  await assert.rejects(
    mergeActors(person, { keepId: lea.id, absorbedId: marc.id }),
    refusal('merge_shares_overlap'),
  )
  await bill('20', [sam], '10')
  await mergeActors(person, { keepId: lea.id, absorbedId: sam.id })
  const owed = (await openClaims(person.userId)).filter((c) => c.share.debtorActorId === lea.id)
  assert.equal(owed.length, 2)
})
