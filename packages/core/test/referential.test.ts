import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { listActors } from '@abacus/ledger'
import { db } from '../src/db/client.ts'
import type { DomainError } from '../src/domain/errors.ts'
import { createActivity, editActivity, listActivities } from '../src/services/catalog.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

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
  assert.equal((await listActors(db(), user)).length, 0)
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
