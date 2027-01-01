import assert from 'node:assert/strict'
import { after, beforeEach, mock, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  catchUp,
  contextFor,
  correctMovement,
  createAccount,
  createSubscription,
  declareMovement,
  deleteMovement,
  movements,
} from '../index.ts'
import { catchUpRecoveries } from './recoveries.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

beforeEach(empty)
after(async () => {
  await empty()
  await closeDb()
})

/** A person with two expenses, a share owed by Lea on each, and two subscriptions. */
async function person(id: string) {
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
  `
  const context = await contextFor(id)
  const account = await createAccount(context, { name: 'Everyday', behavior: 'payment' })
  const owedOn = async (amount: string) => {
    const { movement } = await declareMovement(context, {
      happenedOn: '2026-01-05',
      amount,
      sourceAccountId: account.id,
      targetActor: { name: 'Shop', create: true },
      refundShares: [{ debtor: { name: 'Lea', create: true }, amount: '321.09' }],
    })
    const [share] = await db()<{ id: string }[]>`
      select id from recoveries.advance_share where movement_id = ${movement.id}
    `
    return { expense: movement.id, share: share?.id ?? assert.fail('a share was stated') }
  }
  const received = async (more: { refundsShareId?: string; reservesCommitmentId?: string } = {}) => {
    const { movement } = await declareMovement(context, {
      happenedOn: '2026-01-06',
      amount: '12.34',
      sourceActor: { name: 'Lea', create: true },
      targetAccountId: account.id,
      ...more,
    })
    return movement.id
  }
  const subscribed = async (label: string) => {
    const { commitment } = await createSubscription(context, {
      label,
      actor: { name: 'Shop', create: true },
      accountId: account.id,
      amount: '40',
      periodUnit: 'month',
      firstDueOn: '2026-01-10',
    })
    return commitment.id
  }
  return {
    id,
    context,
    dinner: await owedOn('654.32'),
    trip: await owedOn('765.43'),
    gym: await subscribed('Gym'),
    phone: await subscribed('Phone'),
    received,
  }
}

/** What the image in service writes: the columns of the movement, and nothing else. */
async function tiedAlone(movementId: string, { share = null, commitment = null }: Partial<Tie> = {}) {
  await db()`
    update ledger.movement set refunds_share_id = ${share}, reserves_commitment_id = ${commitment}
    where id = ${movementId}
  `
}
type Tie = { share: string | null; commitment: string | null }

/** Every link of the module, as `movement share` or `movement commitment`. */
const links = async () =>
  (
    await db()`
      select movement_id, share_id as tied_to from recoveries.refund
      union all select movement_id, commitment_id from recoveries.reserve_funding
    `
  )
    .map(({ movementId, tiedTo }) => `${movementId} ${tiedTo}`)
    .sort()

/** The same, as the columns say it. */
const columns = async () =>
  (
    await db()`
      select id, coalesce(refunds_share_id, reserves_commitment_id) as tied_to from ledger.movement
      where coalesce(refunds_share_id, reserves_commitment_id) is not null
    `
  )
    .map(({ id, tiedTo }) => `${id} ${tiedTo}`)
    .sort()

/** Waits until `count` connections to this database wait for a lock. */
async function waiting(count = 1): Promise<void> {
  for (const start = Date.now(); Date.now() - start < 10_000; ) {
    const [row] = await db()<{ waits: number }[]>`
      select count(*)::int as waits from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row && row.waits >= count) return
  }
  assert.fail('nobody waited')
}

/** Runs `meanwhile` while a transaction that did `work` stays open, then lets it end. */
async function during<T>(work: Parameters<typeof inTransaction>[0], meanwhile: () => Promise<T>): Promise<T> {
  const done = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const open = inTransaction(async (tx) => {
    await work(tx)
    done.resolve()
    await released.promise
  })
  open.catch(done.reject)
  await done.promise
  try {
    return await meanwhile()
  } finally {
    released.resolve()
    await open
  }
}

test('a link missing, different or left over is brought back to its column, once', async () => {
  const { dinner, trip, gym, phone, received } = await person('first')
  const kept = await received({ refundsShareId: dinner.share })
  const missing = [await received(), await received()] as const
  const different = [
    await received({ refundsShareId: dinner.share }),
    await received({ reservesCommitmentId: gym }),
  ] as const
  const swapped = await received({ refundsShareId: dinner.share })
  const over = [
    await received({ refundsShareId: trip.share }),
    await received({ reservesCommitmentId: gym }),
  ] as const
  await tiedAlone(missing[0], { share: trip.share })
  await tiedAlone(missing[1], { commitment: phone })
  await tiedAlone(different[0], { share: trip.share })
  await tiedAlone(different[1], { commitment: phone })
  await tiedAlone(swapped, { commitment: gym })
  for (const id of over) await tiedAlone(id)

  assert.deepEqual(await catchUpRecoveries(), { restored: 7 })
  const restored = [
    `${kept} ${dinner.share}`,
    `${missing[0]} ${trip.share}`,
    `${missing[1]} ${phone}`,
    `${different[0]} ${trip.share}`,
    `${different[1]} ${phone}`,
    `${swapped} ${gym}`,
  ].sort()
  assert.deepEqual(await links(), restored)
  assert.deepEqual(await columns(), restored)

  assert.deepEqual(await catchUpRecoveries(), { restored: 0 })
  assert.deepEqual(await links(), restored)
})

test('two starts at once restore each link once', async () => {
  const { dinner, trip, received } = await person('first')
  const ids = [await received(), await received(), await received()] as const
  await tiedAlone(ids[0], { share: dinner.share })
  await tiedAlone(ids[1], { share: trip.share })
  await tiedAlone(ids[2], { share: dinner.share })
  const done = await Promise.all([catchUpRecoveries(), catchUpRecoveries()])
  assert.equal(done[0].restored + done[1].restored, 3)
  assert.deepEqual(await links(), await columns())
})

test('an income deleted while the catch-up waits for it is left out', async () => {
  const { dinner, received } = await person('first')
  const [deleted, kept] = [await received(), await received()]
  await tiedAlone(deleted, { share: dinner.share })
  await tiedAlone(kept, { share: dinner.share })
  let catchUp: Promise<unknown> | undefined
  await during(
    (tx) => tx`delete from ledger.movement where id = ${deleted}`,
    async () => {
      catchUp = catchUpRecoveries()
      await waiting()
    },
  )
  assert.deepEqual(await catchUp, { restored: 1 })
  assert.deepEqual(await links(), [`${kept} ${dinner.share}`])
})

test('a link that changes while the catch-up waits for it is read again', async () => {
  const { dinner, trip, received } = await person('first')
  const income = await received()
  await tiedAlone(income, { share: dinner.share })
  let catchUp: Promise<unknown> | undefined
  await during(
    (tx) => tx`update ledger.movement set refunds_share_id = ${trip.share} where id = ${income}`,
    async () => {
      catchUp = catchUpRecoveries()
      await waiting()
    },
  )
  assert.deepEqual(await catchUp, { restored: 1 })
  assert.deepEqual(await links(), [`${income} ${trip.share}`])
})

test('money tied meanwhile to a commitment nobody kept is left to the next start', async () => {
  const { dinner, gym, received } = await person('first')
  const income = await received()
  await tiedAlone(income, { share: dinner.share })
  let catchUp: Promise<unknown> | undefined
  await during(
    (tx) => tx`
      update ledger.movement set refunds_share_id = null, reserves_commitment_id = ${gym} where id = ${income}
    `,
    async () => {
      catchUp = catchUpRecoveries()
      await waiting()
    },
  )
  assert.deepEqual(await catchUp, { restored: 0 })
  assert.deepEqual(await catchUpRecoveries(), { restored: 1 })
  assert.deepEqual(await links(), [`${income} ${gym}`])
})

test('a gesture that holds a commitment and takes the income after it goes through, and so does the catch-up', async () => {
  const { gym, received } = await person('first')
  const income = await received()
  await tiedAlone(income, { commitment: gym })
  let catchUp: Promise<unknown> | undefined
  await inTransaction(async (tx) => {
    await tx`select from commitments.commitment where id = ${gym} for update`
    catchUp = catchUpRecoveries()
    await waiting()
    await tx`select from ledger.movement where id = ${income} for no key update`
  })
  assert.deepEqual(await catchUp, { restored: 1 })
})

test('a gesture that holds one income and takes another goes through, and so does the catch-up', async () => {
  const { dinner, received } = await person('first')
  const [first, last] = [await received(), await received()].sort()
  for (const income of [first!, last!]) await tiedAlone(income, { share: dinner.share })
  let catchUp: Promise<unknown> | undefined
  await inTransaction(async (tx) => {
    await tx`select from ledger.movement where id = ${last!} for no key update`
    catchUp = catchUpRecoveries()
    await waiting()
    await tx`select from ledger.movement where id = ${first!} for no key update`
  })
  assert.deepEqual(await catchUp, { restored: 2 })
})

test('a gesture on an income not caught up yet keeps its link, and the catch-up has nothing left to do', async () => {
  const { context, dinner, gym, received } = await person('first')
  const [back, ahead] = [await received(), await received()]
  await tiedAlone(back, { share: dinner.share })
  await tiedAlone(ahead, { commitment: gym })
  for (const id of [back, ahead]) {
    const { movement } = await correctMovement(context, { id, note: 'Cash' })
    assert.equal(movement.refundsShareId ?? movement.reservesCommitmentId, id === back ? dinner.share : gym)
  }
  const kept = [`${back} ${dinner.share}`, `${ahead} ${gym}`].sort()
  assert.deepEqual([await columns(), await links()], [kept, kept])
  assert.deepEqual(await catchUpRecoveries(), { restored: 0 })
})

test('a page is read while the catch-up is under way', async () => {
  const { context, dinner, trip, received } = await person('first')
  const [back, blocked] = [await received(), await received()]
  await tiedAlone(back, { share: dinner.share })
  await tiedAlone(blocked, { share: trip.share })
  let catchUp: Promise<unknown> | undefined
  // Stops it halfway, once it holds an income.
  await during(
    (tx) => tx`select from recoveries.advance_share where id = any(${[dinner.share, trip.share]}) for update`,
    async () => {
      catchUp = catchUpRecoveries()
      await waiting()
      assert.equal((await movements(context, {})).movements.length, 4)
      assert.equal((await movements(context, { advances: 'open' })).movements.length, 2)
    },
  )
  assert.deepEqual(await catchUp, { restored: 2 })
})

test('gestures and catch-ups running together lose no link and invent none', {
  timeout: 60_000,
}, async () => {
  const { context, dinner, trip, gym, received } = await person('first')
  for (let round = 0; round < 10; round++) {
    const [one, two, three, four] = [
      await received(),
      await received({ refundsShareId: dinner.share }),
      await received(),
      await received({ reservesCommitmentId: gym }),
    ]
    await tiedAlone(one, { share: dinner.share })
    await tiedAlone(two, { share: trip.share })
    await tiedAlone(three, { commitment: gym })
    await tiedAlone(four)
    await Promise.all([
      catchUpRecoveries(),
      correctMovement(context, { id: one, note: 'Cash' }),
      correctMovement(context, { id: two, refundsShareId: null }),
      deleteMovement(context, { id: three }),
      correctMovement(context, { id: four, refundsMovementId: trip.expense }),
      catchUpRecoveries(),
    ])
    assert.deepEqual(await links(), await columns())
    assert.ok((await links()).includes(`${four} ${trip.share}`))
    for (const id of [one, two, four]) await deleteMovement(context, { id })
  }
})

test('a link that cannot be restored stops the start, and is left as it was', async () => {
  const first = await person('first')
  const second = await person('second')
  await tiedAlone(await first.received(), { share: first.dinner.share })
  // The share of someone else: no gesture allows it.
  const wrong = await second.received()
  await tiedAlone(wrong, { share: first.dinner.share })
  await assert.rejects(catchUp(), { code: 'claim_not_found' })
  assert.ok(!(await links()).some((link) => link.startsWith(wrong)))
})

/** The lines the log writes meanwhile. */
async function logged(work: () => Promise<unknown>): Promise<unknown[]> {
  const write = mock.method(process.stderr, 'write', () => true)
  try {
    await work()
    return write.mock.calls.map(({ arguments: [line] }) => JSON.parse(String(line)))
  } finally {
    write.mock.restore()
  }
}

test('a start logs each person concerned once, and never an amount', async () => {
  const first = await person('first')
  const second = await person('second')
  await first.received({ refundsShareId: first.dinner.share })
  await tiedAlone(await second.received(), { share: second.dinner.share })
  await tiedAlone(await second.received(), { commitment: second.gym })
  const lines = await logged(async () => {
    await catchUp()
    await catchUp()
  })
  assert.deepEqual(lines, [{ event: 'recoveries_caught_up', userId: 'second' }])
})
