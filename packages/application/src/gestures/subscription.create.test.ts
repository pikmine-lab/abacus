import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { createActivity } from '@abacus/core/services/catalog'
import { commitmentLinksOf } from '@abacus/core/services/commitmentLinks'
import { closeDb, db, inTransaction } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  contextFor,
  createAccount,
  createActor,
  createCard,
  createCategory,
  createSubscription,
  listActors,
  Refusal,
  type RefusalCode,
  setTimeZone,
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
afterEach(() => mock.timers.reset())
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const MISSING = '00000000-0000-4000-8000-000000000000'

/** Everything a subscription may be declared with, as this person has it. */
async function belongings(owner: Context) {
  const account = await createAccount(owner, { name: 'Checking', behavior: 'payment' })
  const card = await createCard(owner, {
    name: 'Blue',
    accountId: account.id,
    expiryMonth: '2099-04',
    debitMode: 'immediate',
  })
  const actor = await createActor(owner, { name: 'Transit' })
  const category = await createCategory(owner, { name: 'Transport' })
  const activity = await createActivity(owner.userId, { name: 'Studio' })
  return { account, card, actor, category, activity }
}

type Input = Parameters<typeof createSubscription>[1]

const pass = (accountId: string, more: Partial<Input> = {}): Input => ({
  label: 'Transit pass',
  actor: { name: 'Transit', create: true },
  accountId,
  amount: '80',
  periodUnit: 'month',
  firstDueOn: '2026-05-01',
  ...more,
})

const owes = (name: string, amount: string) => ({ debtor: { name, create: true }, amount })

/** Who the person knows, by name. */
const known = async () => (await listActors(person, {})).actors.map(({ name }) => name).sort()

const recorded = async () => {
  const [row] = await db()<[{ count: number }]>`select count(*)::int as count from commitments.commitment`
  return row.count
}

test('a subscription is given back whole, tied to its activity, with the actors it created', async () => {
  const { account, card, category, activity } = await belongings(person)
  const { commitment, createdActors } = await createSubscription(
    person,
    pass(account.id, {
      label: ' Gym ',
      actor: { name: 'Gym club', create: true },
      amount: '30.005',
      periodCount: 3,
      cardId: card.id,
      categoryId: category.id,
      activityId: activity.id,
      judgment: 'reducible',
      judgmentNote: 'Twice a month at most',
      engagedUntil: '2027-04-30',
      refundShares: [owes('Employer', '10'), owes('Lea', '5')],
    }),
  )

  const named = new Map((await listActors(person, {})).actors.map(({ name, id }) => [name, id]))
  assert.deepEqual(commitment, {
    id: commitment.id,
    kind: 'subscription',
    direction: 'outgoing',
    label: 'Gym',
    actorId: named.get('Gym club'),
    accountId: account.id,
    targetAccountId: null,
    categoryId: category.id,
    cardId: card.id,
    amount: { amount: '30.01', currency: 'EUR' },
    periodUnit: 'month',
    periodCount: 3,
    nextDueOn: '2026-05-01',
    judgment: 'reducible',
    judgmentNote: 'Twice a month at most',
    engagedUntil: '2027-04-30',
    installmentsTotal: null,
    totalAmount: null,
    cancelledOn: null,
    settledOn: null,
    nextAccountMove: null,
  })
  assert.deepEqual(
    createdActors,
    ['Gym club', 'Employer', 'Lea'].map((name) => ({ id: named.get(name), name })),
  )
  assert.equal((await commitmentLinksOf(db(), person.userId)).get(commitment.id)?.activityId, activity.id)
  assert.deepEqual(
    (await recoveries.sharesOn(db(), person.userId, { commitmentIds: [commitment.id] })).map((share) => [
      share.debtorActorId,
      share.amount,
      share.perOccurrence,
    ]),
    [
      [named.get('Employer'), '10.00', true],
      [named.get('Lea'), '5.00', true],
    ],
  )
})

test('someone the person already knows is not created again', async () => {
  const { account, actor } = await belongings(person)
  const { commitment, createdActors } = await createSubscription(
    person,
    pass(account.id, { actor: { name: 'transit', create: true }, refundShares: [owes('TRANSIT', '5')] }),
  )
  assert.equal(commitment.actorId, actor.id)
  assert.deepEqual(createdActors, [])
})

test('a subscription is declared on the day of the person', async () => {
  // Already November 1st in Auckland, still October 31st in Paris.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T13:30:00Z') })
  await setTimeZone(person, { timeZone: 'Pacific/Auckland' })
  const { account } = await belongings(person)
  const { commitment } = await createSubscription(await contextFor('first'), pass(account.id))
  const events = await db()`
    select type, occurred_on from commitments.commitment_event where commitment_id = ${commitment.id}
  `
  assert.deepEqual([...events], [{ type: 'created', occurredOn: '2026-11-01' }])
})

test('what a subscription names has to exist and be of the person', async () => {
  const { account, card } = await belongings(person)
  const theirs = await belongings(stranger)
  const refused: [RefusalCode, (id: string) => Partial<Input>, string][] = [
    ['actor_not_found', (id) => ({ actor: { id } }), theirs.actor.id],
    ['account_not_found', (accountId) => ({ accountId }), theirs.account.id],
    ['card_not_found', (cardId) => ({ cardId }), theirs.card.id],
    ['category_not_found', (categoryId) => ({ categoryId }), theirs.category.id],
    ['activity_not_found', (activityId) => ({ activityId }), theirs.activity.id],
    ['actor_not_found', (id) => ({ refundShares: [{ debtor: { id }, amount: '5' }] }), theirs.actor.id],
  ]
  for (const [code, naming, theirId] of refused)
    for (const id of [theirId, MISSING])
      await assert.rejects(
        createSubscription(person, pass(account.id, { cardId: card.id, ...naming(id) })),
        refusal(code),
        JSON.stringify(naming(id)),
      )
  await assert.rejects(
    createSubscription(person, pass(account.id, { actor: { name: 'Nobody', create: false } })),
    refusal('actor_unknown'),
  )
  assert.equal(await recorded(), 0)
})

test('a refused subscription leaves neither its payee nor who owes a share', async () => {
  const { account, card, activity } = await belongings(person)
  const joint = await createAccount(person, { name: 'Joint', behavior: 'payment' })
  const before = await known()
  const abroad = { name: 'Gym club', create: true }

  const refused: [RefusalCode, Partial<Input>][] = [
    ['account_not_found', { accountId: MISSING }],
    ['card_other_account', { accountId: joint.id, cardId: card.id }],
    ['card_needs_expense', { direction: 'incoming', cardId: card.id }],
    ['activity_not_found', { activityId: MISSING }],
    // What others owe is stated with who owes it, and never exceeds the price.
    ['advance_amount_too_large', { refundShares: [owes('Employer', '81')] }],
    ['advance_amount_too_large', { refundShares: [owes('Employer', '41'), owes('Lea', '40')] }],
    ['share_debtor_repeated', { refundShares: [owes('Employer', '4'), owes('employer', '5')] }],
    ['advance_is_expense', { direction: 'incoming', refundShares: [owes('Employer', '10')] }],
  ]
  for (const [code, more] of refused)
    await assert.rejects(
      createSubscription(person, pass(account.id, { activityId: activity.id, actor: abroad, ...more })),
      refusal(code),
      JSON.stringify(more),
    )
  assert.deepEqual(await known(), before)
  assert.equal(await recorded(), 0)
})

test('a value out of its bounds is refused by the code that says which', async () => {
  const { account } = await belongings(person)
  const refused: (readonly [RefusalCode, object])[] = [
    ...['', '   ', 'x'.repeat(201), 'a\0b'].map((label) => ['bad_label', { label }] as const),
    ...[0, -1, 1.5, 121].map((periodCount) => ['bad_period', { periodCount }] as const),
    ['bad_period', { periodUnit: 'day' }],
    ...['2026-02-31', '9999-12-31'].map((firstDueOn) => ['bad_day', { firstDueOn }] as const),
    ['bad_day', { engagedUntil: '2026-13-01' }],
    ...['0', '0.004', '-5', '10000000000'].map((amount) => ['bad_amount', { amount }] as const),
    ['bad_currency', { currency: 'dollars' }],
    ['note_too_long', { judgmentNote: 'x'.repeat(501) }],
    ['invalid_input', { judgment: 'useless' }],
    ['invalid_input', { direction: 'sideways' }],
  ]
  for (const [code, more] of refused)
    await assert.rejects(
      createSubscription(person, { ...pass(account.id), ...more } as Input),
      refusal(code),
      JSON.stringify(more).slice(0, 60),
    )
  assert.equal(await recorded(), 0)

  // An emoji is one character, and the bounds themselves are taken.
  const { commitment } = await createSubscription(
    person,
    pass(account.id, { label: '🚲'.repeat(200), periodCount: 120, judgmentNote: '🚲'.repeat(500) }),
  )
  assert.deepEqual([commitment.label.length, commitment.periodCount], [400, 120])
})
