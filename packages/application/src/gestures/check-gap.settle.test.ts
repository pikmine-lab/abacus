import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createActivity } from '@abacus/core/services/catalog'
import { flowTotals } from '@abacus/core/services/reports'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  balanceChecks,
  type Context,
  closeAccount,
  contextFor,
  createAccount,
  createActor,
  createCategory,
  declareMovement,
  listActors,
  Refusal,
  type RefusalCode,
  recordBalanceCheck,
  settleCheckGap,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let me: Context
let accountId: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  me = await contextFor('first')
  accountId = (await createAccount(me, { name: 'Checking', behavior: 'payment' })).id
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const eur = (amount: string) => ({ amount, currency: 'EUR' })
const unknown = { name: 'Unknown', create: true }

const check = (declaredBalance: string, checkedOn: string) =>
  recordBalanceCheck(me, { accountId, declaredBalance, checkedOn })
/** Who the person knows, by name. */
const known = async () => (await listActors(me, {})).actors.map(({ name }) => name)

test('a balance adjustment counts in the analysis unless it is declared a ghost', async () => {
  const shop = await createActor(me, { name: 'Shop' })
  await declareMovement(me, {
    happenedOn: '2026-08-01',
    amount: '100',
    sourceAccountId: accountId,
    targetActor: { id: shop.id },
  })
  // The bank is 50 lower than the books: outflows are missing.
  const first = await check('-150', '2026-08-20')
  assert.deepEqual(first.gap, eur('-50.00'))

  const { movement: counted } = await settleCheckGap(me, { checkId: first.id, actor: unknown })
  assert.equal(counted.ghost, false)
  assert.equal((await flowTotals('first', '2026-08-01', '2026-08-31')).expenseGross, '150.00')

  // The same gap again, told as a regularisation that explains nothing.
  const second = await check('-200', '2026-08-25')
  const { movement: ghost } = await settleCheckGap(me, { checkId: second.id, actor: unknown, ghost: true })
  assert.equal(ghost.ghost, true)
  assert.equal((await flowTotals('first', '2026-08-01', '2026-08-31')).expenseGross, '150.00')
  // And the account still says what the bank says.
  assert.deepEqual((await check('-200', '2026-08-26')).gap, eur('0.00'))
})

test('a gap is settled by a movement dated on its check, in the activity of its actor', async () => {
  const activity = await createActivity('first', { name: 'Consulting' })
  const client = await createActor(me, { name: 'Client' })
  await db()`update ledger.actor set activity_id = ${activity.id} where id = ${client.id}`
  const { id } = await check('60', '2026-03-31')
  const { movement, createdActors } = await settleCheckGap(me, { checkId: id, actor: { id: client.id } })
  assert.partialDeepStrictEqual(movement, {
    kind: 'income',
    happenedOn: '2026-03-31',
    amount: eur('60.00'),
    sourceActorId: client.id,
    targetAccountId: accountId,
    activityId: activity.id,
    balanceCheckId: id,
    note: 'Balance adjustment',
  })
  assert.deepEqual(createdActors, [])
  const [settled] = (await balanceChecks(me, {})).checks
  assert.deepEqual([settled?.openGap, settled?.adjustmentId], [eur('0.00'), movement.id])
})

test('someone new is created with the adjustment, or not at all', async () => {
  const { id } = await check('-60', '2026-03-31')
  const settle = (over: object = {}) => settleCheckGap(me, { checkId: id, actor: unknown, ...over })
  await assert.rejects(settle({ categoryId: id }), refusal('category_not_found'))
  await assert.rejects(settle({ actor: { ...unknown, create: false } }), refusal('actor_unknown'))
  await closeAccount(me, { id: accountId, closedOn: '2026-03-30' })
  await assert.rejects(settle(), refusal('account_closed'))
  assert.deepEqual(await known(), [])

  await closeAccount(me, { id: accountId, closedOn: '2026-03-31' })
  const { movement, createdActors } = await settle()
  assert.deepEqual(createdActors, [{ id: movement.targetActorId, name: 'Unknown' }])
  await assert.rejects(
    settle({ actor: { name: 'Someone else', create: true } }),
    refusal('check_already_settled'),
  )
  assert.deepEqual(await known(), ['Unknown'])
})

test('nothing of someone else settles a gap, nor is settled', async () => {
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('second', 'second', 'second@test.local', true)
  `
  const stranger = await contextFor('second')
  const [mine, theirs] = [
    await createActor(me, { name: 'Mine' }),
    await createActor(stranger, { name: 'Theirs' }),
  ]
  const food = await createCategory(stranger, { name: 'Food' })
  const { id: checkId } = await check('-60', '2026-03-31')
  const settle = { checkId, actor: { id: mine.id } }
  await assert.rejects(
    settleCheckGap(stranger, { checkId, actor: { id: theirs.id } }),
    refusal('check_not_found'),
  )
  await assert.rejects(
    settleCheckGap(me, { ...settle, actor: { id: theirs.id } }),
    refusal('actor_not_found'),
  )
  await assert.rejects(settleCheckGap(me, { ...settle, categoryId: food.id }), refusal('category_not_found'))
  assert.equal((await db()`select from ledger.movement`).length, 0)
})
