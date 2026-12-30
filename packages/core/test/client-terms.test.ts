import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { db } from '../src/db/client.ts'
import { DomainError } from '../src/domain/errors.ts'
import { createAccount } from '../src/services/accounts.ts'
import {
  addAlias,
  createActor,
  editActor,
  listActors,
  listActorsWithAliases,
  mergeActors,
  resolveActor,
} from '../src/services/actors.ts'
import { createActivity, createCategory, editCategory } from '../src/services/catalog.ts'
import { clientTermsOf, reassignActor, setClientTerms } from '../src/services/clientTerms.ts'
import { createSubscription } from '../src/services/commitments.ts'
import { declareInvoice, listInvoices } from '../src/services/invoices.ts'
import { declareMovement } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const MISSING = '00000000-0000-4000-8000-000000000000'

const refused = (code: string, message?: string) => (e: unknown) => {
  assert.ok(e instanceof DomainError, String(e))
  assert.equal(e.code, code)
  if (message !== undefined) assert.equal(e.message, message)
  return true
}

test('merging an actor that has invoices moves them to the kept one', async () => {
  const user = await seedUser()
  const activity = await createActivity(user, { name: 'Freelance', kind: 'business' })
  const keep = await createActor(user, { name: 'ACME', activityId: activity.id })
  const duplicate = await createActor(user, { name: 'ACME Corp', activityId: activity.id })
  const invoice = await declareInvoice(user, {
    activityId: activity.id,
    actorId: duplicate.id,
    issuedOn: '2026-03-01',
    baseAmount: 1000,
  })

  assert.equal((await mergeActors(user, keep.id, duplicate.id)).id, keep.id)
  assert.deepEqual(
    (await listInvoices(user)).map((i) => [i.id, i.actorId]),
    [[invoice.id, keep.id]],
  )
  assert.deepEqual(
    (await listActorsWithAliases(user)).map((a) => [a.name, a.aliases, a.activityId]),
    [['ACME', ['ACME Corp'], activity.id]],
  )
})

test('a merge refused by the ledger leaves shares, commitments and invoices where they were', async () => {
  const user = await seedUser()
  const activity = await createActivity(user, { name: 'Freelance', kind: 'business' })
  const account = await createAccount({ userId: user, name: 'Main', behavior: 'payment' })
  const shop = await createActor(user, { name: 'Shop' })
  const keep = await createActor(user, { name: 'ACME' })
  const duplicate = await createActor(user, { name: 'ACME Corp' })
  const holding = await createActor(user, { name: 'Holding' })
  await addAlias(user, holding.id, 'acme corp')
  await declareMovement(user, {
    happenedOn: '2026-03-01',
    amount: 90,
    sourceAccountId: account.id,
    targetActorId: shop.id,
    refundShares: [{ debtorActorId: duplicate.id, amount: 30 }],
  })
  await createSubscription(user, {
    label: 'Hosting',
    actorId: duplicate.id,
    accountId: account.id,
    amount: 10,
    periodUnit: 'month',
    firstDueOn: '2026-04-01',
  })
  await declareInvoice(user, {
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
    mergeActors(user, keep.id, duplicate.id),
    refused('alias_taken', '"ACME Corp" already resolves to an actor'),
  )
  assert.deepEqual(await namedBy(), {
    share: duplicate.id,
    commitment: duplicate.id,
    invoice: duplicate.id,
  })

  await mergeActors(user, holding.id, duplicate.id)
  assert.deepEqual(await namedBy(), { share: holding.id, commitment: holding.id, invoice: holding.id })
})

test('a merge names two actors of the person, and not the same one twice', async () => {
  const user = await seedUser()
  const other = await seedUser('user-2')
  const mine = await createActor(user, { name: 'Mine' })
  const theirs = await createActor(other, { name: 'Theirs' })

  await assert.rejects(
    mergeActors(user, mine.id, mine.id),
    refused('merge_self', 'Cannot merge an actor into itself'),
  )
  for (const id of [theirs.id, MISSING])
    for (const input of [
      { keepId: mine.id, absorbedId: id },
      { keepId: id, absorbedId: mine.id },
    ])
      await assert.rejects(reassignActor(db(), user, input), refused('actor_not_found'))
  assert.deepEqual(
    (await listActors(other)).map((a) => a.name),
    ['Theirs'],
  )
})

test('the terms of a client are read by the actor, and only by its owner', async () => {
  const user = await seedUser()
  const other = await seedUser('user-2')
  const activity = await createActivity(user, { name: 'Freelance' })
  const client = await createActor(user, {
    name: 'ACME',
    activityId: activity.id,
    invoiceVatRate: 20,
    invoiceWithholdingRate: 15.5,
  })
  const shop = await createActor(user, { name: 'Shop' })
  const theirs = await createActor(other, { name: 'Theirs' })

  const terms = await clientTermsOf(db(), user, [client.id, shop.id, theirs.id, client.id])
  assert.deepEqual(
    [...terms].sort(([a]) => (a === client.id ? -1 : 1)),
    [
      [client.id, { activityId: activity.id, invoiceVatRate: '20.00', invoiceWithholdingRate: '15.50' }],
      [shop.id, { activityId: null, invoiceVatRate: null, invoiceWithholdingRate: null }],
    ],
  )
  assert.equal((await clientTermsOf(db(), user, [])).size, 0)
  // Every reading of an actor carries them.
  assert.equal((await resolveActor(user, 'acme')).match?.activityId, activity.id)
  assert.equal((await resolveActor(user, 'acmee')).suggestions[0]?.invoiceVatRate, '20.00')
  assert.equal((await listActors(user))[0]?.invoiceWithholdingRate, '15.50')
})

test('what is not stated stays, and null clears', async () => {
  const user = await seedUser()
  const activity = await createActivity(user, { name: 'Freelance' })
  const actor = await createActor(user, { name: 'ACME', activityId: activity.id, invoiceVatRate: 20 })

  assert.deepEqual(await setClientTerms(db(), user, actor.id, { invoiceWithholdingRate: 0 }), {
    activityId: activity.id,
    invoiceVatRate: '20.00',
    invoiceWithholdingRate: '0.00',
    leftBehind: 0,
  })
  assert.deepEqual(await setClientTerms(db(), user, actor.id, { activityId: null, invoiceVatRate: null }), {
    activityId: null,
    invoiceVatRate: null,
    invoiceWithholdingRate: '0.00',
    leftBehind: 0,
  })
})

test('a rate out of 0 to 100 is refused, and the actor it came with is not created', async () => {
  const user = await seedUser()
  const actor = await createActor(user, { name: 'ACME', invoiceVatRate: 100, invoiceWithholdingRate: 0 })
  for (const rate of [-0.01, 100.01, Number.NaN]) {
    await assert.rejects(createActor(user, { name: 'Other', invoiceVatRate: rate }), refused('bad_rate'))
    await assert.rejects(
      editActor(user, actor.id, { name: 'Renamed', invoiceWithholdingRate: rate }),
      refused('bad_rate', `${rate} is not a percentage`),
    )
  }
  assert.deepEqual(
    (await listActors(user)).map((a) => [a.name, a.invoiceVatRate, a.invoiceWithholdingRate]),
    [['ACME', '100.00', '0.00']],
  )
})

test('an actor is attached to an activity of its owner only', async () => {
  const user = await seedUser()
  const other = await seedUser('user-2')
  const actor = await createActor(user, { name: 'ACME' })
  const theirs = await createActivity(other, { name: 'Theirs' })
  const theirActor = await createActor(other, { name: 'Their actor' })

  for (const activityId of [theirs.id, MISSING])
    await assert.rejects(
      setClientTerms(db(), user, actor.id, { activityId }),
      refused('activity_not_found', `No activity ${activityId} for this user`),
    )
  for (const id of [theirActor.id, MISSING])
    await assert.rejects(
      setClientTerms(db(), user, id, { invoiceVatRate: 20 }),
      refused('actor_not_found', `No actor ${id} for this user`),
    )
  assert.equal((await clientTermsOf(db(), other, [theirActor.id])).get(theirActor.id)?.invoiceVatRate, null)
})

test('a refusal of the ledger reaches whoever calls core as its own, same code and same message', async () => {
  const user = await seedUser()
  const actor = await createActor(user, { name: 'Glovo', aliases: ['glv'] })
  const other = await createActor(user, { name: 'Uber Eats' })
  const food = await createCategory(user, 'Food')
  await createCategory(user, 'Rent')

  await assert.rejects(
    createActor(user, { name: 'glovo' }),
    refused('actor_exists', 'An actor already uses the name or alias "glovo"'),
  )
  await assert.rejects(
    editActor(user, other.id, { name: 'GLOVO' }),
    refused('actor_exists', 'An actor already uses the name "GLOVO"'),
  )
  await assert.rejects(
    addAlias(user, other.id, 'GLV'),
    refused('alias_taken', '"GLV" already resolves to an actor'),
  )
  await assert.rejects(
    createCategory(user, 'food'),
    refused('category_exists', 'A category already uses the name "food"'),
  )
  await assert.rejects(
    editCategory(user, food.id, { name: 'rent' }),
    refused('category_exists', 'A category already uses the name "rent"'),
  )
  for (const [work, message] of [
    [() => editActor(user, MISSING, { name: 'X' }), `No actor ${MISSING} for this user`],
    [() => addAlias(user, MISSING, 'X'), `No actor ${MISSING} for this user`],
  ] as const)
    await assert.rejects(work, refused('actor_not_found', message))
  await assert.rejects(
    editCategory(user, MISSING, { name: 'X' }),
    refused('category_not_found', `No category ${MISSING} for this user`),
  )
  assert.equal((await resolveActor(user, 'GLV')).match?.id, actor.id)
})
