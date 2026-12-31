import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { getMovements } from '@abacus/ledger'
import { db } from '../src/db/client.ts'
import { DomainError } from '../src/domain/errors.ts'
import {
  closeShare,
  describeShares,
  openClaims,
  removeShare,
  setCommitmentSharesIn,
} from '../src/services/advances.ts'
import { createActivity } from '../src/services/catalog.ts'
import { reassignActor, reassignClient } from '../src/services/clientTerms.ts'
import { recordOperations } from '../src/services/investments.ts'
import { declareInvoice } from '../src/services/invoices.ts'
import {
  linkOthers,
  linksOf,
  mirrorRecovery,
  otherLinksOf,
  releaseOthers,
  relinkOthers,
} from '../src/services/movementLinks.ts'
import { type CorrectMovementInput, correctMovement, refundShare } from '../src/services/movements.ts'
import { createFinancing, createSubscription } from './commitments.ts'
import { seedUser, setupDb, shareOf, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement, deleteMovement } from './ledger.ts'

/**
 * What an income pays back or was received for is written twice: in the tables
 * of the recoveries, which count, and on the columns of the movement, for what
 * still reads them. These tests hold the two together, whoever wrote last: the
 * services here, or an image that knows only the columns.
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
  const expense = (amount: number, shares: { debtorActorId: string; amount: number }[] = [], more = {}) =>
    declareMovement(user, {
      happenedOn: '2026-10-05',
      amount,
      sourceAccountId: account.id,
      targetActorId: shop!.id,
      refundShares: shares,
      ...more,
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

test('each gesture writes on the columns what the module records', async () => {
  const { user, lea, marc, expense, income, gym } = await household()
  const correct = (id: string, said: CorrectMovementInput) => correctMovement(user, id, said)
  const early = await income(marc.id, 20)
  const dinner = await expense(90, [{ debtorActorId: lea.id, amount: 30 }], { refundedBy: [early.id] })
  const [ofLea, ofMarc] = (await openClaims(user)).map(({ share }) => share.id)
  const settled = (await links())[early.id]?.share
  assert.ok(settled && settled !== ofLea, 'Marc owed nothing: his share was made for what he brought')
  assert.equal(ofMarc, undefined, 'and it is paid back')

  const back = await refundShare(user, ofLea!, { amount: 10 })
  assert.equal(back.refundsShareId, ofLea)
  assert.deepEqual(await links(), { [early.id]: { share: settled }, [back.id]: { share: ofLea } })

  // Another link, then the other kind, then none.
  const ahead = await income(lea.id, 15, { reservesCommitmentId: gym.id })
  assert.equal(ahead.reservesCommitmentId, gym.id)
  assert.equal(
    (await correct(ahead.id, { reservesCommitmentId: null, refundsMovementId: dinner.id })).refundsShareId,
    ofLea,
  )
  assert.deepEqual((await links())[ahead.id], { share: ofLea })
  assert.equal(
    (await correct(ahead.id, { refundsShareId: null, reservesCommitmentId: gym.id })).refundsShareId,
    null,
  )
  assert.deepEqual((await links())[ahead.id], { commitment: gym.id })
  await correct(ahead.id, { note: 'For the gym', refundsMovementId: null })
  assert.deepEqual((await links())[ahead.id], { commitment: gym.id })
  await correct(ahead.id, { reservesCommitmentId: null })
  assert.equal((await links())[ahead.id], undefined)

  assert.deepEqual(await removeShare(user, ofLea!), [back.id])
  assert.deepEqual(await links(), { [early.id]: { share: settled } })
  await deleteMovement(user, early.id)
  await deleteMovement(user, dinner.id)
  assert.deepEqual(await links(), {})
})

test('an advance refunded on the spot writes both for each share', async () => {
  const { user, lea, marc, expense } = await household()
  const owed = [lea.id, marc.id].map((debtorActorId) => ({ debtorActorId, amount: 30 }))
  const dinner = await expense(90, owed, { refundedNow: true })
  const shares = await db()`select id from recoveries.advance_share where movement_id = ${dinner.id}`
  assert.deepEqual(
    Object.values(await links())
      .map(({ share }) => share)
      .sort(),
    shares.map(({ id }) => id).sort(),
  )
  assert.deepEqual(await openClaims(user), [])
})

test('a refusal leaves neither the link nor its column', async () => {
  const { user, lea, marc, expense, income } = await household()
  const dinner = await expense(90, [{ debtorActorId: lea.id, amount: 30 }])
  const share = await shareOf(dinner.id)
  const cash = await income(lea.id, 40)
  await assert.rejects(
    correctMovement(user, cash.id, { refundsShareId: share }),
    refused('refund_above_share'),
  )
  await assert.rejects(
    correctMovement(user, cash.id, { refundsShareId: share, amount: 10, vatAmount: 1 }),
    refused('vat_needs_registered_activity'),
  )
  await assert.rejects(income(marc.id, 10, { refundsShareId: share }), refused('refund_other_debtor'))
  assert.deepEqual(await links(), {})
})

test('a share is dropped with the refunds only their column knew', async () => {
  const { user, lea, expense, income } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const known = await refundShare(user, share, { amount: 10 })
  const unknown = await income(lea.id, 5)
  await tiedAlone(unknown.id, { share })
  // And the other way round: the table still holds one its column lost.
  const freed = await refundShare(user, share, { amount: 8 })
  await tiedAlone(freed.id, {})

  assert.deepEqual(await removeShare(user, share), [known.id, unknown.id].sort())
  assert.deepEqual(await links(), {})
  assert.equal((await getMovements(db(), user, [known.id, unknown.id, freed.id])).length, 3)
})

test('what came back on the column alone holds against every gesture on the share', async () => {
  const { user, lea, marc, expense, income } = await household()
  const dinner = await expense(90, [{ debtorActorId: lea.id, amount: 30 }])
  const share = await shareOf(dinner.id)
  const back = await income(lea.id, 30)
  await tiedAlone(back.id, { share })
  const owe = (debtorActorId: string, amount: number) => ({ refundShares: [{ debtorActorId, amount }] })

  await assert.rejects(refundShare(user, share), refused('advance_settled'))
  await assert.rejects(correctMovement(user, dinner.id, owe(lea.id, 20)), refused('advance_below_refunds'))
  await assert.rejects(correctMovement(user, dinner.id, owe(marc.id, 30)), refused('advance_has_refund'))
  await assert.rejects(deleteMovement(user, dinner.id), refused('refunded_movement'))
  await assert.rejects(income(lea.id, 1, { refundsMovementId: dinner.id }), refused('refund_above_share'))
  await assert.rejects(income(lea.id, 1, { refundsShareId: share }), refused('refund_above_share'))
  const spare = await income(lea.id, 1)
  for (const refund of [{ refundsShareId: share }, { refundsMovementId: dinner.id }])
    await assert.rejects(correctMovement(user, spare.id, refund), refused('refund_above_share'))

  await correctMovement(user, dinner.id, { note: 'With Lea' })
  assert.deepEqual(await links(), { [back.id]: { share } })
})

test('a link is brought back as its writer left it, once that one is done', async () => {
  const { user, lea, expense, income } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const back = await income(lea.id, 30)
  await tiedAlone(back.id, { share })

  let refund: Promise<{ id: string }> | undefined
  await db().begin(async (other) => {
    await other`update ledger.movement set refunds_share_id = null where id = ${back.id}`
    refund = refundShare(user, share)
    refund.catch(() => {})
    await waitingFor(1)
  })
  const { id } = await refund!
  assert.deepEqual(await links(), { [id]: { share } })
})

test('what was recorded beyond what is owed is corrected on anything but that', async () => {
  const { user, lea, expense } = await household()
  const dinner = await expense(90, [{ debtorActorId: lea.id, amount: 30 }])
  const share = await shareOf(dinner.id)
  const back = await refundShare(user, share)
  await db()`update recoveries.advance_share set amount = 20 where id = ${share}`
  await correctMovement(user, back.id, { note: 'Cash' })
  await assert.rejects(correctMovement(user, back.id, { amount: 25 }), refused('refund_above_share'))

  await db()`update recoveries.advance_share set amount = 100 where id = ${share}`
  await correctMovement(user, dinner.id, { note: 'With Lea', amount: 95 })
  await assert.rejects(correctMovement(user, dinner.id, { amount: 94 }), refused('advance_amount_too_large'))
})

test('a claim on a financing is not dropped under a refund only its column knew', async () => {
  const { user, account, shop, lea, income } = await household()
  const sofa = await createFinancing(user, {
    label: 'Sofa',
    actorId: shop.id,
    accountId: account.id,
    totalAmount: 300,
    installmentsTotal: 3,
    periodUnit: 'month',
    firstDueOn: '2026-10-10',
    refundShares: [{ debtorActorId: lea.id, amount: 90, perOccurrence: false }],
  })
  const [claim] = await openClaims(user)
  const back = await income(lea.id, 30)
  await tiedAlone(back.id, { share: claim!.share.id })
  await assert.rejects(
    db().begin((tx) => setCommitmentSharesIn(tx, user, sofa, [])),
    refused('advance_has_refund'),
  )
})

test('correcting an income keeps, or takes away, a link only its column knew', async () => {
  const { user, lea, expense, income, gym } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const back = await income(lea.id, 10)
  const ahead = await income(lea.id, 15)
  await tiedAlone(back.id, { share })
  await tiedAlone(ahead.id, { commitment: gym.id })

  await correctMovement(user, back.id, { note: 'Cash' })
  await correctMovement(user, ahead.id, { note: 'Cash' })
  assert.deepEqual(await links(), { [back.id]: { share }, [ahead.id]: { commitment: gym.id } })

  await tiedAlone(back.id, { commitment: gym.id })
  await tiedAlone(ahead.id, { share })
  await correctMovement(user, back.id, { reservesCommitmentId: null })
  await correctMovement(user, ahead.id, { refundsShareId: null })
  assert.deepEqual(await links(), {})
})

test('a movement whose links differ is left alone by a gesture on another one', async () => {
  const { user, lea, expense, income } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const back = await income(lea.id, 10)
  await tiedAlone(back.id, { share })
  await correctMovement(user, (await expense(12)).id, { note: 'Bread' })
  assert.equal((await db()`select from recoveries.refund`).length, 0)
})

test('what someone else has to have brought back is none of a gesture that names it', async () => {
  const { user, lea, expense, income } = await household()
  const theirs = await household('user-2')
  const share = await shareOf((await theirs.expense(90, [{ debtorActorId: theirs.lea.id, amount: 30 }])).id)
  const back = await theirs.income(theirs.lea.id, 10)
  await tiedAlone(back.id, { share })
  const mine = await income(lea.id, 10)
  await assert.rejects(
    correctMovement(user, mine.id, { refundsMovementId: back.id }),
    refused('movement_not_found'),
  )
  await assert.rejects(correctMovement(user, mine.id, { refundsShareId: share }), refused('claim_not_found'))
  await correctMovement(user, (await expense(12)).id, { note: 'Bread' })
  assert.equal((await db()`select from recoveries.refund`).length, 0)
})

test('a correction keeps the link another one made while it waited', async () => {
  const { user, lea, expense, income } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const back = await income(lea.id, 10)
  await Promise.all([
    correctMovement(user, back.id, { refundsShareId: share }),
    correctMovement(user, back.id, { note: 'Cash' }),
    correctMovement(user, back.id, { ghost: true }),
  ])
  assert.deepEqual(await links(), { [back.id]: { share } })
  const [row] = await getMovements(db(), user, [back.id])
  assert.deepEqual([row?.note, row?.ghost], ['Cash', true])
})

test('two incomes that pay back one expense at once never make it owe more than it cost', async () => {
  const { user, lea, marc, expense, income } = await household()
  const gestures = {
    declared: async (expenseId: string) =>
      [lea, marc].map(
        ({ id }) =>
          () =>
            income(id, 40, { refundsMovementId: expenseId }),
      ),
    corrected: async (expenseId: string) =>
      (await Promise.all([lea, marc].map(({ id }) => income(id, 40)))).map(
        ({ id }) =>
          () =>
            correctMovement(user, id, { refundsMovementId: expenseId }),
      ),
  }
  for (const [how, prepare] of Object.entries(gestures)) {
    const { id } = await expense(60)
    const both = await prepare(id)
    let paid: Promise<unknown>[] = []
    await db().begin(async (other) => {
      await other`select from ledger.movement where id = ${id} for update`
      paid = both.map((pay) => pay())
      for (const one of paid) one.catch(() => {})
      await waitingFor(2)
    })
    const refusals = (await Promise.allSettled(paid)).flatMap((one) =>
      one.status === 'rejected' ? [one.reason.code] : [],
    )
    assert.deepEqual(refusals, ['advance_amount_too_large'], how)
  }
  assert.equal(Object.keys(await links()).length, 2)
})

test('the columns take what they are given, and nothing else of the movement', async () => {
  const { user, lea, expense, income, gym } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const cash = await income(lea.id, 10)
  const read = async () => (await linksOf(db(), user, [cash.id])).get(cash.id)!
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

test('a merge moves the shares and the invoices of the person alone', async () => {
  const { user, lea, marc, expense } = await household()
  const activity = await createActivity(user, { name: 'Freelance', kind: 'business' })
  const { id } = await declareInvoice(user, {
    activityId: activity.id,
    actorId: lea.id,
    issuedOn: '2026-10-01',
    baseAmount: 100,
  })
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  const client = async () => (await db()`select actor_id from invoice where id = ${id}`)[0]?.actorId
  await reassignClient(db(), await seedUser('user-2'), lea.id, marc.id)
  assert.equal(await client(), lea.id)

  await db().begin((tx) => reassignActor(tx, user, { keepId: marc.id, absorbedId: lea.id }))
  assert.equal(await client(), marc.id)
  assert.equal((await describeShares(user, [share])).get(share)?.share.debtorActorId, marc.id)
  await expense(60, [
    { debtorActorId: lea.id, amount: 10 },
    { debtorActorId: marc.id, amount: 10 },
  ])
  await assert.rejects(
    db().begin((tx) => reassignActor(tx, user, { keepId: marc.id, absorbedId: lea.id })),
    refused('merge_shares_overlap'),
  )
})

test('a merge takes the commitments before the shares, as every gesture does', async () => {
  const { user, shop, lea, expense, gym } = await household()
  const share = await shareOf((await expense(90, [{ debtorActorId: shop.id, amount: 30 }])).id)
  let merge: Promise<void> | undefined
  await db().begin(async (other) => {
    await other`select from commitments.commitment where id = ${gym.id} for update`
    merge = db().begin((tx) => reassignActor(tx, user, { keepId: lea.id, absorbedId: shop.id }))
    merge.catch(() => {})
    await waitingFor(1)
    await other`select from recoveries.advance_share where id = ${share} for update`
  })
  await merge
  assert.equal((await openClaims(user))[0]?.share.debtorActorId, lea.id)
})

test('a share is read, written off or dropped by its owner only', async () => {
  const { user, lea, expense } = await household()
  const other = await seedUser('user-2')
  const share = await shareOf((await expense(90, [{ debtorActorId: lea.id, amount: 30 }])).id)
  await assert.rejects(removeShare(other, share), refused('claim_not_found'))
  await assert.rejects(closeShare(other, share), refused('claim_not_found'))
  await assert.rejects(refundShare(other, share), refused('claim_not_found'))
  assert.equal((await describeShares(other, [share])).size, 0)
  assert.deepEqual(await openClaims(other), [])
  assert.equal((await openClaims(user)).length, 1)
  assert.equal((await closeShare(user, share)).closed, true)
})
