import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createAccount } from '@abacus/core/services/accounts'
import { createActivity } from '@abacus/core/services/catalog'
import { declareInvoice, listInvoices, settleInvoice } from '@abacus/core/services/invoices'
import { declareMovement, listMovements } from '@abacus/core/services/movements'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  createActor,
  listActors,
  mergeActors,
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
  const account = await createAccount({ userId, name: 'Main', behavior: 'payment' })
  await declareMovement(userId, {
    happenedOn: '2026-01-10',
    amount: 500,
    sourceActorId: duplicate.id,
    targetAccountId: account.id,
  })

  assert.deepEqual(await mergeActors(person, { keepId: keep.id, absorbedId: duplicate.id }), keep)

  const [movement] = await listMovements(userId)
  assert.equal(movement?.sourceActorId, keep.id)
  assert.equal((await listActors(person, { name: 'ACME Corp' })).actors[0]?.id, keep.id)
})

test('the invoices of the absorbed actor follow, paid or not, with what was paid on them', async () => {
  const { userId } = person
  const activity = await createActivity(userId, { name: 'Freelance', kind: 'business' })
  const account = await createAccount({ userId, name: 'Main', behavior: 'payment' })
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
    (await listMovements(userId)).map((movement) => [movement.invoiceId, movement.sourceActorId]),
    [[paid.id, keep.id]],
  )
})

test('a refused merge moves nothing', async () => {
  const { userId } = person
  const account = await createAccount({ userId, name: 'Main', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  const keep = await createActor(person, { name: 'ACME' })
  const duplicate = await createActor(person, { name: 'ACME Corp' })
  // A third actor answers to the name the merge would keep as an alias.
  await createActor(person, { name: 'Holding', aliases: ['acme corp'] })
  await declareMovement(userId, {
    happenedOn: '2026-03-01',
    amount: 90,
    sourceAccountId: account.id,
    targetActorId: shop.id,
    refundShares: [keep, duplicate].map(({ id }) => ({ debtorActorId: id, amount: 30 })),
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
