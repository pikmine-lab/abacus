import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createActivity } from '@abacus/core/services/catalog'
import { commitmentLinksOf } from '@abacus/core/services/commitmentLinks'
import { declareAsset, listAssets } from '@abacus/core/services/investments'
import { plansOf } from '@abacus/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  createAccount,
  createInvestmentPlan,
  Refusal,
  type RefusalCode,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let stranger: Context

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  stranger = await contextFor('second')
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const MISSING = '00000000-0000-4000-8000-000000000000'

/** Everything a plan may be declared with, as this person has it. */
async function belongings(owner: Context) {
  const { userId } = owner
  const cash = await createAccount(owner, { name: 'Cash', behavior: 'payment' })
  const broker = await createAccount(owner, { name: 'Broker', behavior: 'investment' })
  const house = await declareAsset(userId, { name: 'House share' })
  const activity = await createActivity(userId, { name: 'Studio' })
  return { cash, broker, house, activity }
}

type Input = Parameters<typeof createInvestmentPlan>[1]

const WORLD = {
  kind: 'security',
  priceSource: 'yahoo',
  priceSourceRef: 'WRLD.PA',
  name: 'Amundi MSCI World',
  isin: null,
} as const

const assetNames = async () => (await listAssets(person.userId)).map(({ name }) => name).sort()

const recorded = async () => {
  const [row] = await db()<[{ count: number }]>`select count(*)::int as count from commitments.commitment`
  return row.count
}

test('a plan is given back whole, tied to what it buys and to its activity', async () => {
  const { cash, broker, house, activity } = await belongings(person)
  const { commitment } = await createInvestmentPlan(person, {
    label: ' House, monthly ',
    accountId: cash.id,
    targetAccountId: broker.id,
    asset: { id: house.id },
    amount: '100',
    periodUnit: 'month',
    firstDueOn: '2026-02-02',
    activityId: activity.id,
  })
  assert.deepEqual(commitment, {
    id: commitment.id,
    kind: 'investment_plan',
    direction: 'outgoing',
    label: 'House, monthly',
    actorId: null,
    accountId: cash.id,
    targetAccountId: broker.id,
    categoryId: null,
    cardId: null,
    amount: { amount: '100.00', currency: 'EUR' },
    periodUnit: 'month',
    periodCount: 1,
    nextDueOn: '2026-02-02',
    judgment: null,
    judgmentNote: null,
    engagedUntil: null,
    installmentsTotal: null,
    totalAmount: null,
    cancelledOn: null,
    settledOn: null,
    nextAccountMove: null,
  })
  assert.deepEqual((await commitmentLinksOf(db(), person.userId)).get(commitment.id), {
    activityId: activity.id,
    assetId: house.id,
  })
  assert.deepEqual([...(await plansOf(db(), person.userId))], [[commitment.id, house.id]])
  const events = await db()`
    select type, occurred_on from commitments.commitment_event where commitment_id = ${commitment.id}
  `
  assert.deepEqual([...events], [{ type: 'created', occurredOn: person.today }])
})

test('of several faults, a plan is refused for the same one every time', async () => {
  const { cash, broker, house } = await belongings(person)
  const terms = { label: 'World', amount: '100', periodUnit: 'month', firstDueOn: '2026-02-02' } as const
  const faulty = (more: Partial<Input>) =>
    createInvestmentPlan(person, {
      ...terms,
      accountId: cash.id,
      targetAccountId: broker.id,
      asset: { id: MISSING },
      activityId: MISSING,
      ...more,
    })
  const taken = { name: house.name, instrument: WORLD }
  await assert.rejects(faulty({ asset: taken, accountId: MISSING }), refusal('asset_exists'))
  await assert.rejects(faulty({ targetAccountId: cash.id }), refusal('not_an_investment_account'))
  await assert.rejects(faulty({}), refusal('activity_not_found'))
  assert.equal(await recorded(), 0)
})

/** A plan of this person, buying what it is told to. */
async function planner() {
  const { cash, broker, house } = await belongings(person)
  const declare = (more: Partial<Input>) =>
    createInvestmentPlan(person, {
      label: 'World',
      accountId: cash.id,
      targetAccountId: broker.id,
      asset: { id: house.id },
      amount: '100',
      periodUnit: 'month',
      firstDueOn: '2026-02-02',
      ...more,
    })
  return { cash, broker, house, declare }
}

test('an instrument found on a market is declared with the plan, once', async () => {
  const { declare } = await planner()
  const bought = async (name: string) => {
    const { commitment } = await declare({ asset: { name, instrument: WORLD } })
    return (await commitmentLinksOf(db(), person.userId)).get(commitment.id)?.assetId
  }
  const assetId = await bought('World fund')
  assert.deepEqual(await assetNames(), ['House share', 'World fund'])

  // Held already, under a name of its own: the plan buys more of it.
  assert.equal(await bought('Another name'), assetId)
  assert.deepEqual(await assetNames(), ['House share', 'World fund'])
})

test('a plan feeds an open investment account, never the one it leaves', async () => {
  const { cash, broker, declare } = await planner()
  const refused: [RefusalCode, Partial<Input>][] = [
    ['not_an_investment_account', { accountId: broker.id, targetAccountId: cash.id }],
    ['same_account', { accountId: broker.id }],
  ]
  for (const [code, more] of refused) await assert.rejects(declare(more), refusal(code), code)
  assert.equal(await recorded(), 0)
})

test('a refused plan does not leave the asset it was to buy', async () => {
  const { broker, declare } = await planner()
  const asset = { name: 'World fund', instrument: WORLD }
  const refused: [RefusalCode, Partial<Input>][] = [
    ['same_account', { accountId: broker.id }],
    ['account_not_found', { accountId: MISSING }],
    ['activity_not_found', { activityId: MISSING }],
    ['bad_day', { firstDueOn: '9999-12-31' }],
    // The name is taken by another asset.
    ['asset_exists', { asset: { ...asset, name: 'House share' } }],
  ]
  for (const [code, more] of refused)
    await assert.rejects(declare({ asset, ...more }), refusal(code), JSON.stringify(more))
  assert.deepEqual(await assetNames(), ['House share'])
  assert.equal(await recorded(), 0)
})

test('what a plan names has to exist and be of the person', async () => {
  const { declare } = await planner()
  const theirs = await belongings(stranger)
  const refused: [RefusalCode, (id: string) => Partial<Input>, string][] = [
    ['account_not_found', (accountId) => ({ accountId }), theirs.cash.id],
    ['account_not_found', (targetAccountId) => ({ targetAccountId }), theirs.broker.id],
    ['asset_not_found', (id) => ({ asset: { id } }), theirs.house.id],
    ['activity_not_found', (activityId) => ({ activityId }), theirs.activity.id],
  ]
  for (const [code, naming, theirId] of refused)
    for (const id of [theirId, MISSING])
      await assert.rejects(declare(naming(id)), refusal(code), JSON.stringify(naming(id)))
  assert.equal(await recorded(), 0)
})
