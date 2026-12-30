import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import type { DomainError } from '../src/domain/errors.ts'
import { createAccount } from '../src/services/accounts.ts'
import { createActor, editActor, listActors, resolveActor } from '../src/services/actors.ts'
import { createActivity, editActivity, listActivities } from '../src/services/catalog.ts'
import { declareMovement, listMovements } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

test('an actor corrects its name and its activity, and the history stays put', async () => {
  const user = await seedUser()
  const freelance = await createActivity(user, { name: 'Freelance' })
  const account = await createAccount({ userId: user, name: 'Courant', behavior: 'payment' })
  const actor = await createActor(user, { name: 'ACME Crop' })
  await declareMovement(user, {
    happenedOn: '2026-02-10',
    amount: 900,
    sourceActorId: actor.id,
    targetAccountId: account.id,
  })

  const fixed = await editActor(user, actor.id, { name: 'ACME Corp', activityId: freelance.id })
  assert.equal(fixed.name, 'ACME Corp')
  assert.equal(fixed.activityId, freelance.id)

  // The typo stops resolving; attaching the activity does not reclassify what
  // was already written under it.
  assert.equal((await resolveActor(user, 'ACME Corp')).match?.id, actor.id)
  assert.equal((await resolveActor(user, 'ACME Crop')).match, null)
  assert.equal((await listMovements(user))[0]!.activityId, null)
})

test('an activity renames, and a taken name is refused', async () => {
  const user = await seedUser()
  const freelance = await createActivity(user, { name: 'Frelance' })
  await createActivity(user, { name: 'Rental' })

  assert.equal((await editActivity(user, freelance.id, { name: 'Freelance' })).name, 'Freelance')

  await assert.rejects(
    editActivity(user, freelance.id, { name: 'RENTAL' }),
    (e: DomainError) => e.code === 'activity_exists',
  )
  assert.deepEqual(
    (await listActivities(user)).map((a) => a.name),
    ['Freelance', 'Rental'],
  )
  assert.equal((await listActors(user)).length, 0)
})

test('correcting something that is not yours fails as missing', async () => {
  const user = await seedUser()
  const other = await seedUser('user-2')
  const activity = await createActivity(other, { name: 'Theirs' })

  await assert.rejects(
    editActivity(user, activity.id, { name: 'Mine' }),
    (e: DomainError) => e.code === 'activity_not_found',
  )
})
