import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createActivity, setActivityAccounts } from '@abacus/core/services/catalog'
import { commitmentLinksOf } from '@abacus/core/services/commitmentLinks'
import { declareAsset, listOperations } from '@abacus/core/services/investments'
import { assetsOf, plansOf } from '@abacus/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  changeCommitmentAccount,
  commitments,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createCard,
  createCategory,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  editCommitment,
  listActors,
  movements,
  Refusal,
  type RefusalCode,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties. An instrument belongs to nobody.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user, market.instrument cascade`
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

/** Everything a commitment may be corrected with, as this person has it. */
async function belongings(owner: Context) {
  const { userId } = owner
  const checking = await createAccount(owner, { name: 'Checking', behavior: 'payment' })
  const broker = await createAccount(owner, { name: 'Broker', behavior: 'investment' })
  const card = await createCard(owner, {
    name: 'Blue',
    accountId: checking.id,
    expiryMonth: '2099-04',
    debitMode: 'immediate',
  })
  const shop = await createActor(owner, { name: 'Shop' })
  const category = await createCategory(owner, { name: 'Leisure' })
  const activity = await createActivity(userId, { name: 'Studio' })
  const fund = await declareAsset(userId, { name: 'Fund' })
  return { checking, broker, card, shop, category, activity, fund }
}

/** The person, with a commitment of each kind. */
async function engaged() {
  const own = await belongings(person)
  const monthly = { accountId: own.checking.id, periodUnit: 'month', firstDueOn: '2026-05-01' } as const
  const actor = { id: own.shop.id }
  const subscription = await createSubscription(person, { ...monthly, label: 'Music', actor, amount: '80' })
  const salary = await createSubscription(person, {
    ...monthly,
    label: 'Salary',
    actor,
    amount: '900',
    direction: 'incoming',
  })
  const financing = await createFinancing(person, {
    ...monthly,
    label: 'Sofa',
    actor,
    totalAmount: '300',
    installmentsTotal: 3,
  })
  const plan = await createInvestmentPlan(person, {
    ...monthly,
    label: 'Savings plan',
    targetAccountId: own.broker.id,
    asset: { id: own.fund.id },
    amount: '100',
  })
  return {
    ...own,
    subscription: subscription.commitment,
    salary: salary.commitment,
    financing: financing.commitment,
    plan: plan.commitment,
  }
}

/** Found on a market, and followed by nobody yet. */
const WORLD = {
  name: 'World fund',
  instrument: {
    kind: 'security',
    priceSource: 'yahoo',
    priceSourceRef: 'WRLD.PA',
    name: 'Amundi MSCI World',
    isin: 'LU1681043599',
  },
} as const

type Edit = Omit<Parameters<typeof editCommitment>[1], 'id'>

const edited = async (id: string, edit: Edit) => (await editCommitment(person, { id, ...edit })).commitment

const owes = (name: string, amount: string, perOccurrence = true) => ({
  debtor: { name, create: true },
  amount,
  perOccurrence,
})

/** Confirms the next occurrence, and gives its movement. */
const confirmed = async (id: string, quantity?: string) =>
  (await confirmOccurrence(person, { id, ...(quantity && { quantity }) })).movement

/** What others owe of a commitment, or of the expense that paid one of its occurrences. */
async function owedOn(on: { commitment: string } | { movement: string }) {
  const actors = new Map((await listActors(person, {})).actors.map(({ id, name }) => [id, name]))
  const rows =
    'commitment' in on
      ? await recoveries.sharesOn(db(), person.userId, { commitmentIds: [on.commitment] })
      : await db()<{ debtorActorId: string; amount: string; perOccurrence: boolean }[]>`
          select debtor_actor_id, amount, per_occurrence from advance_share
          where movement_id = ${on.movement} order by amount desc
        `
  return rows.map((share) => [actors.get(share.debtorActorId), share.amount, share.perOccurrence])
}

/** Everything a correction may write, to show that a refused one wrote nothing. */
async function stored(): Promise<string[]> {
  const rows = await db()<{ row: string }[]>`
    select c::text as row from commitments.commitment c
    union all select e::text from commitments.commitment_event e
    union all select i::text from commitments.financing_installment i
    union all select s::text from advance_share s
    union all select a::text from ledger.actor a
    union all select h::text from investments.asset h
    union all select p::text from investments.plan p
    union all select q::text from market.instrument q
    order by 1
  `
  return rows.map(({ row }) => row)
}

test('a correction says what a commitment is from now on, not what it already produced', async () => {
  const { subscription, shop, checking } = await engaged()
  const past = await confirmed(subscription.id)

  const { commitment, createdActors } = await editCommitment(person, {
    id: subscription.id,
    label: ' Streaming ',
    actor: { name: 'Streaming SAS', create: true },
    periodCount: 2,
  })
  const [provider] = createdActors
  assert.equal(provider?.name, 'Streaming SAS')
  // The amount has its own dated history: an edit never touches it.
  assert.deepEqual(commitment, {
    ...subscription,
    label: 'Streaming',
    actorId: provider.id,
    periodCount: 2,
    nextDueOn: '2026-06-01',
  })

  // What already happened, happened with the actor it happened with.
  const { movements: listed } = await movements(person, {})
  assert.deepEqual(
    listed.map((movement) => [movement.id, movement.targetActorId, movement.sourceAccountId]),
    [[past.id, shop.id, checking.id]],
  )
  assert.equal((await confirmed(subscription.id)).targetActorId, provider.id)
})

test('what is absent keeps its value, and null clears it', async () => {
  const { subscription, category, activity, card } = await engaged()
  const filed = await edited(subscription.id, {
    categoryId: category.id,
    activityId: activity.id,
    cardId: card.id,
    engagedUntil: '2027-06-30',
  })
  assert.deepEqual(filed, {
    ...subscription,
    categoryId: category.id,
    cardId: card.id,
    engagedUntil: '2027-06-30',
  })
  assert.deepEqual(await edited(subscription.id, {}), filed)
  const activityOf = async () =>
    (await commitmentLinksOf(db(), person.userId)).get(subscription.id)?.activityId
  assert.equal(await activityOf(), activity.id)

  const cleared = { categoryId: null, activityId: null, cardId: null, engagedUntil: null }
  assert.deepEqual(await edited(subscription.id, cleared), subscription)
  assert.equal(await activityOf(), null)
})

test('a subscription given another activity and lock-in date carries them from its next occurrence', async () => {
  const { subscription, checking } = await engaged()
  const [before, later] = [
    await createActivity(person.userId, { name: 'Workshop' }),
    await createActivity(person.userId, { name: 'Choir' }),
  ]
  for (const activity of [before, later]) {
    await db()`update activity set kind = 'business' where id = ${activity.id}`
    await setActivityAccounts(person.userId, activity.id, [checking.id])
  }
  await edited(subscription.id, { activityId: before.id, engagedUntil: '2026-12-31' })
  const first = await confirmed(subscription.id)

  await edited(subscription.id, { activityId: later.id, engagedUntil: '2027-06-30' })
  const read = (await commitments(person, {})).commitments.find(({ id }) => id === subscription.id)
  assert.deepEqual([read?.activityId, read?.engagedUntil], [later.id, '2027-06-30'])
  const second = await confirmed(subscription.id)
  const filed = new Map((await movements(person, {})).movements.map((m) => [m.id, m.activityId]))
  assert.deepEqual([filed.get(first.id), filed.get(second.id)], [before.id, later.id])
})

test('a plan corrected to feed another account and buy another asset does so from its next occurrence', async () => {
  const { plan, broker, fund } = await engaged()
  const first = await confirmed(plan.id, '1')
  const savings = await createAccount(person, { name: 'Savings', behavior: 'investment' })
  const bonds = await declareAsset(person.userId, { name: 'Bond fund' })

  await edited(plan.id, { targetAccountId: savings.id, asset: { id: bonds.id } })
  const { pending } = await commitments(person, { until: '2026-06-01' })
  const due = pending.find(({ commitmentId }) => commitmentId === plan.id)
  assert.deepEqual(due?.placement, { targetAccountId: savings.id, assetId: bonds.id })
  const second = await confirmed(plan.id, '2')

  assert.deepEqual([first.targetAccountId, second.targetAccountId], [broker.id, savings.id])
  const bought = new Map(
    (await listOperations(person.userId)).map((o) => [o.movementId, [o.accountId, o.assetId]]),
  )
  assert.deepEqual(
    [bought.get(first.id), bought.get(second.id)],
    [
      [broker.id, fund.id],
      [savings.id, bonds.id],
    ],
  )
})

test('a plan corrected to buy an asset never followed declares it, once', async () => {
  const { plan, fund } = await engaged()
  const bought = async () => (await plansOf(db(), person.userId)).get(plan.id)
  await edited(plan.id, { asset: WORLD })
  const world = (await assetsOf(db(), person.userId)).find(({ name }) => name === 'World fund')
  assert.ok(world?.instrumentId)
  assert.equal(await bought(), world.id)

  // Held from now on, whatever it is called the next time.
  await edited(plan.id, { asset: { id: fund.id } })
  await edited(plan.id, { asset: { ...WORLD, name: 'Another name' } })
  assert.equal(await bought(), world.id)
  assert.equal((await assetsOf(db(), person.userId)).length, 2)
  assert.equal((await commitmentLinksOf(db(), person.userId)).get(plan.id)?.assetId, world.id)
})

test('a plan whose correction is refused leaves no asset behind', async () => {
  const { plan, checking, fund } = await engaged()
  const before = await stored()
  const refused: [RefusalCode, Edit][] = [
    ['asset_exists', { asset: { ...WORLD, name: fund.name } }],
    ['bad_label', { label: 'x'.repeat(201) }],
    ['not_an_investment_account', { targetAccountId: checking.id }],
    ['account_not_found', { targetAccountId: MISSING }],
    ['activity_not_found', { activityId: MISSING }],
    ['advance_is_expense', { refundShares: [owes('Lea', '10')] }],
  ]
  for (const [code, edit] of refused)
    await assert.rejects(edited(plan.id, { asset: WORLD, ...edit }), refusal(code), code)
  assert.deepEqual(await stored(), before)
})

test('a correction that says nothing of the asset writes neither of its two places', async () => {
  const { plan, fund } = await engaged()
  const bonds = await declareAsset(person.userId, { name: 'Bond fund' })
  const places = async () => [
    (await plansOf(db(), person.userId)).get(plan.id),
    (await commitmentLinksOf(db(), person.userId)).get(plan.id)?.assetId,
  ]
  // As an image that knows only the column leaves them.
  await db()`update commitments.commitment set asset_id = ${bonds.id} where id = ${plan.id}`
  await edited(plan.id, { label: 'Renamed' })
  assert.deepEqual(await places(), [fund.id, bonds.id])
  await edited(plan.id, { asset: { id: fund.id } })
  assert.deepEqual(await places(), [fund.id, fund.id])
  await edited(plan.id, { asset: { id: bonds.id } })
  assert.deepEqual(await places(), [bonds.id, bonds.id])
  await assert.rejects(
    edited(plan.id, { activityId: MISSING, asset: { id: MISSING } }),
    refusal('activity_not_found'),
  )
})

test('the shares are restated whole, and apply from the next occurrence', async () => {
  const { subscription } = await engaged()
  await edited(subscription.id, { refundShares: [owes('Employer', '40')] })
  const first = await confirmed(subscription.id)

  await edited(subscription.id, { refundShares: [owes('Employer', '30'), owes('Lea', '20')] })
  const second = await confirmed(subscription.id)
  assert.deepEqual(await owedOn({ movement: second.id }), [
    ['Employer', '30.00', false],
    ['Lea', '20.00', false],
  ])
  // A correction that says nothing of them leaves them.
  await edited(subscription.id, { label: 'Streaming' })
  assert.deepEqual(await owedOn({ commitment: subscription.id }), [
    ['Employer', '30.00', true],
    ['Lea', '20.00', true],
  ])

  await edited(subscription.id, { refundShares: null })
  assert.deepEqual(await owedOn({ commitment: subscription.id }), [])
  assert.deepEqual(await owedOn({ movement: (await confirmed(subscription.id)).id }), [])
  // What was already confirmed keeps the claim it was written with.
  assert.deepEqual(await owedOn({ movement: first.id }), [['Employer', '40.00', false]])
})

test('a financing is shared per installment, on its total, or both, within every installment', async () => {
  const { financing } = await engaged()
  for (const refundShares of [
    [owes('Lea', '200', false), owes('Marc', '101', false)],
    // Half the total takes 50 of each installment of 100: 60 more is too much.
    [owes('Lea', '150', false), owes('Marc', '60')],
  ])
    await assert.rejects(edited(financing.id, { refundShares }), refusal('advance_amount_too_large'))

  await edited(financing.id, { refundShares: [owes('Lea', '150', false), owes('Marc', '40')] })
  assert.deepEqual(await owedOn({ commitment: financing.id }), [
    ['Lea', '150.00', false],
    ['Marc', '40.00', true],
  ])
  // Each installment carries the share per installment; the claim on the total stays one claim.
  assert.deepEqual(await owedOn({ movement: (await confirmed(financing.id)).id }), [['Marc', '40.00', false]])
})

test('what a correction names has to exist and be of the person', async () => {
  const { subscription, plan } = await engaged()
  const theirs = await belongings(stranger)
  const refused: [RefusalCode, string, (id: string) => Edit, string][] = [
    ['actor_not_found', subscription.id, (id) => ({ actor: { id } }), theirs.shop.id],
    ['card_not_found', subscription.id, (cardId) => ({ cardId }), theirs.card.id],
    ['category_not_found', subscription.id, (categoryId) => ({ categoryId }), theirs.category.id],
    ['activity_not_found', subscription.id, (activityId) => ({ activityId }), theirs.activity.id],
    [
      'actor_not_found',
      subscription.id,
      (id) => ({ refundShares: [{ debtor: { id }, amount: '5', perOccurrence: true }] }),
      theirs.shop.id,
    ],
    ['account_not_found', plan.id, (targetAccountId) => ({ targetAccountId }), theirs.broker.id],
    ['asset_not_found', plan.id, (id) => ({ asset: { id } }), theirs.fund.id],
    ['activity_not_found', plan.id, (activityId) => ({ activityId }), theirs.activity.id],
  ]
  const before = await stored()
  for (const [code, commitment, naming, theirId] of refused)
    for (const id of [theirId, MISSING])
      await assert.rejects(edited(commitment, naming(id)), refusal(code), JSON.stringify(naming(id)))
  assert.deepEqual(await stored(), before)
})

test('a refused correction changes nothing, and leaves neither payee nor debtor', async () => {
  const { subscription, salary, financing, plan, broker, fund, card } = await engaged()
  const joint = await createAccount(person, { name: 'Joint', behavior: 'payment' })
  await changeCommitmentAccount(person, { id: subscription.id, accountId: joint.id })
  const before = await stored()

  const refused: [RefusalCode, string, Edit][] = [
    ['card_other_account', subscription.id, { cardId: card.id }],
    ['card_needs_expense', salary.id, { cardId: card.id }],
    ['activity_not_found', subscription.id, { activityId: MISSING }],
    ['bad_label', subscription.id, { label: 'x'.repeat(201) }],
    ['advance_amount_too_large', subscription.id, { refundShares: [owes('Employer', '81')] }],
    // A subscription has no total: its shares are per occurrence.
    ['claim_needs_financing', subscription.id, { refundShares: [owes('Employer', '40', false)] }],
    ['advance_is_expense', salary.id, { refundShares: [owes('Employer', '10')] }],
    ['financing_has_no_lock_in', financing.id, { engagedUntil: '2027-01-01' }],
    ['financing_has_no_lock_in', financing.id, { engagedUntil: '2027-01-01', targetAccountId: MISSING }],
    // Only a plan feeds an account and buys an asset, and it pays nobody.
    ...[subscription.id, financing.id].flatMap((id): [RefusalCode, string, Edit][] => [
      ['not_a_placement', id, { targetAccountId: broker.id }],
      ['not_a_placement', id, { asset: { id: fund.id } }],
      ['not_a_placement', id, { asset: WORLD }],
      // Said before any other fault of the correction.
      ['not_a_placement', id, { asset: { id: fund.id }, categoryId: MISSING }],
    ]),
    ['placement_has_no_actor', plan.id, {}],
    ['placement_has_no_actor', plan.id, { asset: WORLD }],
  ]
  for (const [code, id, edit] of refused)
    await assert.rejects(
      editCommitment(person, { id, actor: { name: 'Newcomer', create: true }, ...edit }),
      refusal(code),
      JSON.stringify(edit).slice(0, 80),
    )
  assert.deepEqual(await stored(), before)
})

test('a commitment recorded out of the bounds is still corrected on everything else', async () => {
  const { subscription, category } = await engaged()
  const label = 'x'.repeat(300)
  await db()`
    update commitments.commitment set label = ${label}, period_count = 1000 where id = ${subscription.id}
  `
  const whole = { label, periodUnit: 'month', periodCount: 1000 } as const
  const filed = await edited(subscription.id, { ...whole, categoryId: category.id })
  assert.deepEqual([filed.categoryId, filed.label, filed.periodCount], [category.id, label, 1000])

  await assert.rejects(edited(subscription.id, { ...whole, label: `${label}x` }), refusal('bad_label'))
  for (const periodCount of [999, 0, 1.5, 1e21])
    await assert.rejects(edited(subscription.id, { ...whole, periodCount }), refusal('bad_period'))
  await assert.rejects(edited(subscription.id, { label: ' ' }), refusal('bad_label'))
  await assert.rejects(edited(subscription.id, { label: 'x'.repeat(100_001) }), refusal('bad_label'))
})
