import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { listActors } from '@abacus/ledger'
import { db } from '../src/db/client.ts'
import { DomainError } from '../src/domain/errors.ts'
import { createActivity } from '../src/services/catalog.ts'
import { clientTermsOf, reassignActor, setClientTerms } from '../src/services/clientTerms.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createActor } from './ledger.ts'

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

test('a merge names two actors of the person', async () => {
  const user = await seedUser()
  const other = await seedUser('user-2')
  const mine = await createActor(user, { name: 'Mine' })
  const theirs = await createActor(other, { name: 'Theirs' })

  for (const id of [theirs.id, MISSING])
    for (const input of [
      { keepId: mine.id, absorbedId: id },
      { keepId: id, absorbedId: mine.id },
    ])
      await assert.rejects(reassignActor(db(), user, input), refused('actor_not_found'))
  assert.deepEqual(
    (await listActors(db(), other)).map((a) => a.name),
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

test('a rate out of 0 to 100 is refused, and nothing it came with is written', async () => {
  const user = await seedUser()
  const actor = await createActor(user, { name: 'ACME', invoiceVatRate: 100, invoiceWithholdingRate: 0 })
  for (const rate of [-0.01, 100.01, Number.NaN])
    for (const input of [
      { invoiceVatRate: rate, invoiceWithholdingRate: 1 },
      { invoiceVatRate: 1, invoiceWithholdingRate: rate },
    ])
      await assert.rejects(
        setClientTerms(db(), user, actor.id, input),
        refused('bad_rate', `${rate} is not a percentage`),
      )
  const terms = (await clientTermsOf(db(), user, [actor.id])).get(actor.id)
  assert.deepEqual([terms?.invoiceVatRate, terms?.invoiceWithholdingRate], ['100.00', '0.00'])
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
