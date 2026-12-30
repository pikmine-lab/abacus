import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { linkCandidates } from '../src/services/advances.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

test('a link is offered across the whole history, never to an income that already says what it is', async () => {
  const user = await seedUser()
  const checking = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const lea = await createActor(user, { name: 'Léa' })
  const old = await declareMovement(user, {
    happenedOn: '2023-06-01',
    amount: 60,
    sourceAccountId: checking.id,
    targetActorId: lea.id,
  })
  const free = await declareMovement(user, {
    happenedOn: '2026-01-02',
    amount: 20,
    sourceActorId: lea.id,
    targetAccountId: checking.id,
  })
  await declareMovement(user, {
    happenedOn: '2026-01-03',
    amount: 30,
    sourceActorId: lea.id,
    targetAccountId: checking.id,
    refundsMovementId: old.id,
  })

  assert.deepEqual(
    (await linkCandidates(user, 'expense', 'lea 60')).map((m) => m.id),
    [old.id],
  )
  assert.deepEqual(
    (await linkCandidates(user, 'income', 'lea')).map((m) => m.id),
    [free.id],
  )
})
