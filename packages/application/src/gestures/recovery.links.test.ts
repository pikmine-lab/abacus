import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { DomainError } from '@abacus/core/domain/errors'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  confirmOccurrence,
  contextFor,
  correctMovement,
  createAccount,
  createActor,
  createFinancing,
  createSubscription,
  declareMovement,
  deleteMovement,
  editCommitment,
  movements,
  Refusal,
  type RefusalCode,
} from '../index.ts'

/*
 * What an income pays back or was received for is written twice for now: on the
 * movement, and in the tables of the recoveries. Whatever a gesture does, both say
 * the same thing. An image that knows only the movement may write there alone: what
 * it recorded counts for the next gesture that touches it, as anything else does.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let account: string
let shop: string
let lea: string
let marc: string
let gym: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
  account = (await createAccount(person, { name: 'Everyday', behavior: 'payment' })).id
  shop = (await createActor(person, { name: 'Shop' })).id
  lea = (await createActor(person, { name: 'Lea' })).id
  marc = (await createActor(person, { name: 'Marc' })).id
  const { commitment } = await createSubscription(person, {
    label: 'Gym',
    actor: { id: shop },
    accountId: account,
    amount: '40',
    periodUnit: 'month',
    firstDueOn: '2026-01-10',
  })
  gym = commitment.id
})
after(async () => {
  await empty()
  await closeDb()
})

type Said = Partial<Parameters<typeof declareMovement>[1]>
const owe = (debtor: string, amount: string) => ({ refundShares: [{ debtor: { id: debtor }, amount }] })

const spent = async (amount: string, said: Said = {}) => {
  const movement = { happenedOn: '2026-01-05', amount, sourceAccountId: account, targetActor: { id: shop } }
  return (await declareMovement(person, { ...movement, ...said })).movement.id
}
const received = async (from: string, amount: string, said: Said = {}) => {
  const movement = { happenedOn: '2026-01-06', amount, sourceActor: { id: from }, targetAccountId: account }
  return (await declareMovement(person, { ...movement, ...said })).movement.id
}
const correct = async (id: string, said: Omit<Parameters<typeof correctMovement>[1], 'id'>) =>
  (await correctMovement(person, { id, ...said })).movement

/** The share of the person in an expense. */
async function shareOf(expense: string, debtor: string): Promise<string> {
  const [movement] = (await movements(person, { ids: [expense] })).movements
  const share = movement?.shares.find(({ debtorActorId }) => debtorActorId === debtor)
  return share?.id ?? assert.fail('nothing is owed')
}

/** A sofa of 300 in three installments, and the share of its total that Lea owes. */
async function sofa() {
  const { commitment } = await createFinancing(person, {
    label: 'Sofa',
    actor: { id: shop },
    accountId: account,
    totalAmount: '300',
    installmentsTotal: 3,
    periodUnit: 'month',
    firstDueOn: '2026-01-10',
    refundShares: [{ debtor: { id: lea }, amount: '90', perOccurrence: false }],
  })
  const [claim] = await db()<{ id: string }[]>`
    select id from recoveries.advance_share where commitment_id = ${commitment.id} and movement_id is null
  `
  return { id: commitment.id, share: claim?.id ?? assert.fail('nothing is owed on the total') }
}

/** What each income is tied to, as the tables say it, once checked that its movement says the same. */
async function links(): Promise<Record<string, { share: string } | { commitment: string }>> {
  const rows = await db()<Record<'id' | 'refunds' | 'reserves', string | null>[]>`
    select id, refunds_share_id as refunds, reserves_commitment_id as reserves from ledger.movement
    where refunds_share_id is not null or reserves_commitment_id is not null
    order by id
  `
  const tables = await db()<Record<'id' | 'refunds' | 'reserves', string | null>[]>`
    select movement_id as id, share_id as refunds, null as reserves from recoveries.refund
    union all
    select movement_id, null, commitment_id from recoveries.reserve_funding
    order by id
  `
  assert.deepEqual([...rows], [...tables])
  return Object.fromEntries(
    tables.map(({ id, refunds, reserves }) => [id, refunds ? { share: refunds } : { commitment: reserves! }]),
  )
}

/** Ties an income as an image that knows only its movement does. */
async function tiedAlone(income: string, { share, commitment }: { share?: string; commitment?: string }) {
  await db()`
    update ledger.movement
    set refunds_share_id = ${share ?? null}, reserves_commitment_id = ${commitment ?? null}
    where id = ${income}
  `
}

const refused = (gesture: Promise<unknown>, code: RefusalCode) =>
  assert.rejects(
    gesture,
    (error) => (error instanceof Refusal || error instanceof DomainError) && error.code === code,
    code,
  )

test('an income declared with what it pays back or was received for is tied in both places', async () => {
  const early = await received(marc, '20')
  const dinner = await spent('90', { ...owe(lea, '30'), refundedBy: [early] })
  const [ofLea, ofMarc] = [await shareOf(dinner, lea), await shareOf(dinner, marc)]
  const toShare = await received(lea, '10', { refundsShareId: ofLea })
  const toExpense = await received(lea, '5', { refundsMovementId: dinner })
  const ahead = await received(lea, '15', { reservesCommitmentId: gym })
  const known = {
    [early]: { share: ofMarc },
    [toShare]: { share: ofLea },
    [toExpense]: { share: ofLea },
    [ahead]: { commitment: gym },
  }
  assert.deepEqual(await links(), known)

  // Paid back on the spot by both, each by an income that the gesture declares itself.
  const owed = [...owe(lea, '12').refundShares, ...owe(marc, '8').refundShares]
  const lunch = await spent('40', { refundShares: owed, refundedNow: true })
  const now = await links()
  const added = Object.entries(now).flatMap(([id, link]) => (id in known ? [] : [link]))
  assert.equal(added.length, 2)
  for (const debtor of [lea, marc]) {
    const share = await shareOf(lunch, debtor)
    assert.ok(added.some((link) => 'share' in link && link.share === share))
  }

  // Refused after it was tied: nothing of it stays, in either place.
  await refused(
    received(lea, '5', { refundsShareId: ofLea, vatAmount: '1' }),
    'vat_needs_registered_activity',
  )
  assert.deepEqual(await links(), now)
})

test('a correction changes the link in both places, keeps it, or takes it away', async () => {
  const dinner = await spent('90', owe(lea, '30'))
  const share = await shareOf(dinner, lea)
  const income = await received(lea, '15', { reservesCommitmentId: gym })

  await correct(income, { reservesCommitmentId: null, refundsMovementId: dinner })
  assert.deepEqual(await links(), { [income]: { share } })
  await correct(income, { note: 'Cash' })
  assert.deepEqual(await links(), { [income]: { share } })
  await correct(income, { refundsShareId: null, reservesCommitmentId: gym })
  assert.deepEqual(await links(), { [income]: { commitment: gym } })
  await correct(income, { reservesCommitmentId: null })
  assert.deepEqual(await links(), {})

  await correct(dinner, { refundedBy: [income] })
  assert.deepEqual(await links(), { [income]: { share } })
  await deleteMovement(person, { id: income })
  assert.deepEqual(await links(), {})
})

test('what came back on the movement alone holds against every gesture on the share', async () => {
  const dinner = await spent('90', owe(lea, '30'))
  const share = await shareOf(dinner, lea)
  const back = await received(lea, '30')
  const spare = await received(lea, '1')
  await tiedAlone(back, { share })

  await refused(correct(dinner, owe(lea, '20')), 'advance_below_refunds')
  await refused(correct(dinner, owe(marc, '30')), 'advance_has_refund')
  await refused(correct(dinner, { refundShares: null }), 'advance_has_refund')
  await refused(deleteMovement(person, { id: dinner }), 'refunded_movement')
  for (const link of [{ refundsShareId: share }, { refundsMovementId: dinner }]) {
    await refused(received(lea, '1', link), 'refund_above_share')
    await refused(correct(spare, link), 'refund_above_share')
  }

  await correct(dinner, { note: 'With Lea' })
  assert.deepEqual(await links(), { [back]: { share } })
})

test('a correction keeps, or takes away, what the movement alone said of an income', async () => {
  const share = await shareOf(await spent('90', owe(lea, '30')), lea)
  const [back, ahead] = [await received(lea, '10'), await received(lea, '15')]
  await tiedAlone(back, { share })
  await tiedAlone(ahead, { commitment: gym })
  const kept = [await correct(back, { note: 'Cash' }), await correct(ahead, { note: 'Cash' })]
  assert.deepEqual(
    kept.map(({ refundsShareId, reservesCommitmentId }) => [refundsShareId, reservesCommitmentId]),
    [
      [share, null],
      [null, gym],
    ],
  )
  assert.deepEqual(await links(), { [back]: { share }, [ahead]: { commitment: gym } })

  // Tied otherwise since, by the same image.
  await tiedAlone(back, { commitment: gym })
  await tiedAlone(ahead, { share })
  await correct(back, { reservesCommitmentId: null })
  await correct(ahead, { refundsShareId: null })
  assert.deepEqual(await links(), {})
})

test('what is owed on the total of a financing stands under a refund that its movement alone said', async () => {
  const { id, share } = await sofa()
  const back = await received(lea, '30')
  await tiedAlone(back, { share })
  const owed = (amount: string) => ({
    refundShares: [{ debtor: { id: lea }, amount, perOccurrence: false }],
  })
  await refused(editCommitment(person, { id, refundShares: null }), 'advance_has_refund')
  await refused(editCommitment(person, { id, ...owed('20') }), 'advance_below_refunds')
  await editCommitment(person, { id, ...owed('60') })
  assert.deepEqual(await links(), { [back]: { share } })
})

test('what came back on the total of a financing counts when an installment is what is paid back', async () => {
  const { id, share } = await sofa()
  const { movement: installment } = await confirmOccurrence(person, { id })
  const [back, spare] = [await received(lea, '30'), await received(lea, '90')]
  await tiedAlone(back, { share })

  await refused(received(lea, '90', { refundsMovementId: installment.id }), 'refund_above_share')
  await refused(correct(spare, { refundsMovementId: installment.id }), 'refund_above_share')
  await refused(correct(installment.id, { refundedBy: [spare] }), 'refund_above_share')

  const rest = await received(lea, '60', { refundsMovementId: installment.id })
  assert.deepEqual(await links(), { [back]: { share }, [rest]: { share } })
})

test('what came back on a share counts when another of its refunds is raised', async () => {
  const share = await shareOf(await spent('90', owe(lea, '90')), lea)
  const income = await received(lea, '30', { refundsShareId: share })
  const back = await received(lea, '30')
  await tiedAlone(back, { share })

  await refused(correct(income, { amount: '90' }), 'refund_above_share')
  await correct(income, { amount: '60' })
  assert.deepEqual(await links(), { [income]: { share }, [back]: { share } })
})
