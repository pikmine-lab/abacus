import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { getMovements } from '@abacus/ledger'
import { db } from '../src/db/client.ts'
import { DomainError } from '../src/domain/errors.ts'
import { createActivity } from '../src/services/catalog.ts'
import { reassignClient } from '../src/services/clientTerms.ts'
import { recordOperations } from '../src/services/investments.ts'
import { declareInvoice } from '../src/services/invoices.ts'
import {
  catchUpLinks,
  linkOthers,
  mirrorRecovery,
  otherLinksOf,
  releaseOthers,
  relinkOthers,
} from '../src/services/movementLinks.ts'
import { createFinancing, createSubscription } from './commitments.ts'
import { seedUser, setupDb, shareOf, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement } from './ledger.ts'

/*
 * What the gestures call of core to tie a movement. What an income pays back or
 * was received for is written twice: in the tables of the recoveries, which count,
 * and on the columns of the movement, for what still reads them. That a gesture
 * keeps the two alike is proven at its entry (recovery.links.test.ts, in
 * packages/application): here, what each function brings from one to the other.
 */

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

const refused = (code: string) => (e: unknown) => e instanceof DomainError && e.code === code

async function household(id = 'user-1') {
  const user = await seedUser(id)
  const account = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const [shop, lea, marc] = await Promise.all(
    ['Shop', 'Lea', 'Marc'].map((name) => createActor(user, { name })),
  )
  const expense = (amount: number, shares: { debtorActorId: string; amount: number }[] = []) =>
    declareMovement(user, {
      happenedOn: '2026-10-05',
      amount,
      sourceAccountId: account.id,
      targetActorId: shop!.id,
      refundShares: shares,
    })
  const income = (from: string, amount: number, more = {}) =>
    declareMovement(user, {
      happenedOn: '2026-10-06',
      amount,
      sourceActorId: from,
      targetAccountId: account.id,
      ...more,
    })
  const gym = await createSubscription(user, {
    label: 'Gym',
    actorId: shop!.id,
    accountId: account.id,
    amount: 40,
    periodUnit: 'month',
    firstDueOn: '2026-10-10',
  })
  return { user, account, shop: shop!, lea: lea!, marc: marc!, expense, income, gym }
}

/** What each income is tied to, as the tables of the module say it, once checked that its columns say the same. */
async function links(): Promise<Record<string, { share?: string; commitment?: string }>> {
  const rows = await db()<Record<'id' | 'column' | 'table' | 'funds' | 'funded', string | null>[]>`
    select m.id, m.refunds_share_id as column, r.share_id as table,
           m.reserves_commitment_id as funds, f.commitment_id as funded
    from ledger.movement m
    left join recoveries.refund r on r.movement_id = m.id
    left join recoveries.reserve_funding f on f.movement_id = m.id
  `
  for (const row of rows)
    assert.deepEqual([row.column, row.funds], [row.table, row.funded], `the columns of ${row.id}`)
  return Object.fromEntries(
    rows.flatMap(({ id, table, funded }) =>
      table || funded
        ? [[id, { ...(table && { share: table }), ...(funded && { commitment: funded }) }]]
        : [],
    ),
  )
}

/** Ties an income as an image that knows only the columns does. */
async function tiedAlone(movementId: string, column: { share?: string | null; commitment?: string | null }) {
  await db()`
    update ledger.movement
    set refunds_share_id = ${column.share ?? null}, reserves_commitment_id = ${column.commitment ?? null}
    where id = ${movementId}
  `
}

/** Once that many sessions wait for a lock another one holds. */
async function waitingFor(sessions: number) {
  for (let tries = 0; tries < 200; tries++) {
    const [row] = await db()<{ n: number }[]>`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `
    if (row!.n >= sessions) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`${sessions} sessions were to wait for a lock`)
}

/** Brings the module what the columns alone say of these, as a gesture does before it touches them. */
const caughtUp = (userId: string, concerned: Parameters<typeof catchUpLinks>[2]) =>
  db().begin((tx) => catchUpLinks(tx, userId, concerned))

test('what a column alone says of an income is brought to the module, however the gesture names it', async () => {
  const { user, account, shop, lea, expense, income, gym } = await household()
  const dinner = await expense(90, [{ debtorActorId: lea.id, amount: 30 }])
  const share = await shareOf(dinner.id)
  const sofa = await createFinancing(user, {
    ...{ label: 'Sofa', actorId: shop.id, accountId: account.id },
    ...{ totalAmount: 300, installmentsTotal: 3, firstDueOn: '2026-10-10' },
    refundShares: [{ debtorActorId: lea.id, amount: 90, perOccurrence: false }],
  })
  const [claim] = await db()<[{ id: string }]>`
    select id from recoveries.advance_share where commitment_id = ${sofa.id}
  `
  const back = await income(lea.id, 10)
  for (const [said, concerned] of [
    [{ share }, { movementIds: [back.id] }],
    [{ commitment: gym.id }, { movementIds: [undefined, back.id] }],
    [{ share }, { shareIds: [null, share] }],
    // Taken away on the column, and still held by the table.
    [{}, { shareIds: [share] }],
    [{ share }, { movementIds: [dinner.id] }],
    [{ share: claim.id }, { commitmentIds: [sofa.id] }],
  ] as const) {
    await tiedAlone(back.id, said)
    await caughtUp(user, concerned)
    assert.deepEqual(await links(), Object.keys(said).length > 0 ? { [back.id]: said } : {})
  }
})

test('a link is brought back as its writer left it, once that one is done', async () => {
  const { user, lea, expense, income } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const back = await income(lea.id, 30)
  await tiedAlone(back.id, { share })

  let catching: Promise<unknown> | undefined
  await db().begin(async (other) => {
    await other`update ledger.movement set refunds_share_id = null where id = ${back.id}`
    catching = caughtUp(user, { shareIds: [share] })
    catching.catch(() => {})
    await waitingFor(1)
  })
  await catching
  assert.deepEqual(await links(), {})
})

test('a link that differs is left alone by what is about another movement, or someone else', async () => {
  const { user, lea, expense, income } = await household()
  const other = await seedUser('user-2')
  const dinner = await expense(90, [{ debtorActorId: lea.id, amount: 30 }])
  const share = await shareOf(dinner.id)
  const back = await income(lea.id, 10)
  await tiedAlone(back.id, { share })

  await caughtUp(user, { movementIds: [(await expense(12)).id] })
  await caughtUp(user, {})
  await caughtUp(other, { movementIds: [back.id, dinner.id], shareIds: [share] })
  assert.equal((await db()`select from recoveries.refund`).length, 0)
})

test('the columns take what they are given, and nothing else of the movement', async () => {
  const { lea, expense, income, gym } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const cash = await income(lea.id, 10)
  const read = async () => {
    const [row] = await db()`select * from ledger.movement where id = ${cash.id}`
    const { updatedAt, ...columns } = row!
    return columns
  }
  const plain = await read()
  await mirrorRecovery(db(), cash.id, { refundsShareId: share, reservesCommitmentId: null })
  assert.deepEqual(await read(), { ...plain, refundsShareId: share })
  await mirrorRecovery(db(), cash.id, { refundsShareId: null, reservesCommitmentId: gym.id })
  assert.deepEqual(await read(), { ...plain, reservesCommitmentId: gym.id })
})

test('the other links are written and read without a word of the recoveries', async () => {
  const { user, account, lea, expense, income, gym } = await household()
  await seedUser('user-2')
  const activity = await createActivity(user, { name: 'Freelance', kind: 'business', vatRegistered: true })
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const cash = await income(lea.id, 10, { refundsShareId: share })
  const [movement] = await getMovements(db(), user, [cash.id])
  const none = {
    activityId: null,
    vatAmount: null,
    invoiceId: null,
    levyId: null,
    levyEntry: null,
    levyPeriodStart: null,
    levyInstalment: null,
    commitmentId: null,
  }
  const others = async (userId = user) => (await otherLinksOf(db(), userId, [cash.id])).get(cash.id)

  assert.deepEqual(await others(), none)
  assert.equal(await others('user-2'), undefined)
  const linked = { ...none, activityId: activity.id, vatAmount: '2.00' }
  assert.deepEqual(
    await relinkOthers(db(), user, movement!, { activityId: activity.id, vatAmount: 2 }),
    linked,
  )
  // What is not said is read again, and kept.
  assert.deepEqual(await relinkOthers(db(), user, movement!, {}), linked)
  assert.deepEqual(await relinkOthers(db(), user, movement!, { vatAmount: null }), {
    ...linked,
    vatAmount: null,
  })
  assert.deepEqual(await linkOthers(db(), user, movement!, { activityId: null, commitmentId: gym.id }), {
    ...none,
    commitmentId: gym.id,
  })
  assert.deepEqual(await links(), { [cash.id]: { share } })
  await assert.rejects(relinkOthers(db(), 'user-2', movement!, {}), refused('movement_not_found'))
  assert.equal(account.id, movement!.targetAccountId)
})

test('an operation stands without the movement that paid for it, its owner only', async () => {
  const { user, expense } = await household()
  await seedUser('user-2')
  const broker = await createAccount({ userId: user, name: 'Broker', behavior: 'investment' })
  const [fee] = await recordOperations(user, [
    {
      accountId: broker.id,
      type: 'fee',
      amount: 2,
      operatedOn: '2026-10-05',
    },
  ])
  const paid = await expense(2)
  await db()`update investment_operation set movement_id = ${paid.id} where id = ${fee!.id}`
  const paidBy = async () =>
    (await db()`select movement_id from investment_operation where id = ${fee!.id}`)[0]?.movementId
  await releaseOthers(db(), 'user-2', paid.id)
  assert.equal(await paidBy(), paid.id)
  await releaseOthers(db(), user, paid.id)
  assert.equal(await paidBy(), null)
})

test('the invoices of a client go to another one of the same person only', async () => {
  const { user, lea, marc } = await household()
  const activity = await createActivity(user, { name: 'Freelance', kind: 'business' })
  const { id } = await declareInvoice(user, {
    activityId: activity.id,
    actorId: lea.id,
    issuedOn: '2026-10-01',
    baseAmount: 100,
  })
  const client = async () => (await db()`select actor_id from invoice where id = ${id}`)[0]?.actorId
  await reassignClient(db(), await seedUser('user-2'), lea.id, marc.id)
  assert.equal(await client(), lea.id)
  await reassignClient(db(), user, lea.id, marc.id)
  assert.equal(await client(), marc.id)
})
