import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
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
  createFinancing,
  financingSchedule,
  listActors,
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

/** Everything a financing may be declared with, as this person has it. */
async function belongings(owner: Context) {
  const account = await createAccount(owner, { name: 'Checking', behavior: 'payment' })
  const card = await createCard(owner, {
    name: 'Blue',
    accountId: account.id,
    expiryMonth: '2099-04',
    debitMode: 'immediate',
  })
  const actor = await createActor(owner, { name: 'Store' })
  const category = await createCategory(owner, { name: 'Furniture' })
  const activity = await createActivity(owner.userId, { name: 'Studio' })
  return { account, card, actor, category, activity }
}

type Input = Parameters<typeof createFinancing>[1]

const sofa = (accountId: string, more: Partial<Input> = {}): Input => ({
  label: 'Sofa',
  actor: { name: 'Sofa shop', create: true },
  accountId,
  totalAmount: '300',
  installmentsTotal: 3,
  firstDueOn: '2026-05-31',
  ...more,
})

const owes = (name: string, amount: string, perOccurrence: boolean) => ({
  debtor: { name, create: true },
  amount,
  perOccurrence,
})

/** The days and amounts of a schedule, one text a line. */
const lines = (...said: string[]) =>
  said.map((line) => {
    const [dueOn = '', amount = ''] = line.split(' ')
    return { dueOn, amount }
  })

const scheduleOf = async (id: string) =>
  (await financingSchedule(person, { id })).installments.map(
    ({ dueOn, amount }) => `${dueOn} ${amount.amount}`,
  )

/** Who the person knows, by name. */
const known = async () => (await listActors(person, {})).actors.map(({ name }) => name).sort()

const recorded = async () => {
  const [row] = await db()<[{ count: number }]>`select count(*)::int as count from commitments.commitment`
  return row.count
}

test('a financing declared by its total is written as equal installments, and given back whole', async () => {
  const { account, card, category, activity } = await belongings(person)
  const { commitment, createdActors } = await createFinancing(
    person,
    sofa(account.id, {
      totalAmount: '1000',
      cardId: card.id,
      categoryId: category.id,
      activityId: activity.id,
    }),
  )

  const shop = (await listActors(person, {})).actors.find(({ name }) => name === 'Sofa shop')
  assert.deepEqual(commitment, {
    id: commitment.id,
    kind: 'financing',
    direction: 'outgoing',
    label: 'Sofa',
    actorId: shop?.id,
    accountId: account.id,
    targetAccountId: null,
    categoryId: category.id,
    cardId: card.id,
    amount: { amount: '333.33', currency: 'EUR' },
    periodUnit: 'month',
    periodCount: 1,
    nextDueOn: '2026-05-31',
    judgment: null,
    judgmentNote: null,
    engagedUntil: null,
    installmentsTotal: 3,
    totalAmount: { amount: '1000.00', currency: 'EUR' },
    cancelledOn: null,
    settledOn: null,
    nextAccountMove: null,
  })
  assert.deepEqual(createdActors, [{ id: shop?.id, name: 'Sofa shop' }])
  assert.deepEqual(await scheduleOf(commitment.id), [
    '2026-05-31 333.33',
    '2026-06-30 333.33',
    '2026-07-30 333.34',
  ])
  assert.equal((await commitmentLinksOf(db(), person.userId)).get(commitment.id)?.activityId, activity.id)
  const events = await db()`
    select type, occurred_on from commitments.commitment_event where commitment_id = ${commitment.id}
  `
  assert.deepEqual([...events], [{ type: 'created', occurredOn: person.today }])
})

test('a schedule is kept as the contract states it, with or without the total', async () => {
  const { account } = await belongings(person)
  const installments = lines('2026-05-10 50', '2026-06-12 150', '2026-07-10 100')
  for (const totalAmount of ['300', undefined]) {
    const { commitment } = await createFinancing(person, {
      ...sofa(account.id, { installments }),
      totalAmount,
    })
    assert.deepEqual(await scheduleOf(commitment.id), [
      '2026-05-10 50.00',
      '2026-06-12 150.00',
      '2026-07-10 100.00',
    ])
    assert.deepEqual([commitment.amount.amount, commitment.totalAmount?.amount], ['50.00', '300.00'])
  }
})

test('others pay back a part of each installment, or of the total, or both', async () => {
  const { account } = await belongings(person)
  const { commitment, createdActors } = await createFinancing(
    person,
    sofa(account.id, { refundShares: [owes('Lea', '150', false), owes('Marc', '40', true)] }),
  )
  const named = new Map(createdActors.map(({ name, id }) => [name, id]))
  assert.deepEqual([...named.keys()], ['Sofa shop', 'Lea', 'Marc'])
  assert.deepEqual(
    (await recoveries.sharesOn(db(), person.userId, { commitmentIds: [commitment.id] })).map((share) => [
      share.debtorActorId,
      share.amount,
      share.perOccurrence,
    ]),
    [
      [named.get('Lea'), '150.00', false],
      [named.get('Marc'), '40.00', true],
    ],
  )
})

test('what a financing names has to exist and be of the person', async () => {
  const { account } = await belongings(person)
  const theirs = await belongings(stranger)
  const refused: [RefusalCode, (id: string) => Partial<Input>, string][] = [
    ['actor_not_found', (id) => ({ actor: { id } }), theirs.actor.id],
    ['account_not_found', (accountId) => ({ accountId }), theirs.account.id],
    ['card_not_found', (cardId) => ({ cardId }), theirs.card.id],
    ['category_not_found', (categoryId) => ({ categoryId }), theirs.category.id],
    ['activity_not_found', (activityId) => ({ activityId }), theirs.activity.id],
    [
      'actor_not_found',
      (id) => ({ refundShares: [{ debtor: { id }, amount: '5', perOccurrence: false }] }),
      theirs.actor.id,
    ],
  ]
  for (const [code, naming, theirId] of refused)
    for (const id of [theirId, MISSING])
      await assert.rejects(
        createFinancing(person, sofa(account.id, naming(id))),
        refusal(code),
        JSON.stringify(naming(id)),
      )
  assert.equal(await recorded(), 0)
})

test('a refused financing leaves neither its creditor nor who owes a share', async () => {
  const { account, card } = await belongings(person)
  const joint = await createAccount(person, { name: 'Joint', behavior: 'payment' })
  const before = await known()
  const refused: [RefusalCode, Partial<Input>][] = [
    ['account_not_found', { accountId: MISSING }],
    ['card_other_account', { accountId: joint.id, cardId: card.id }],
    ['schedule_length_mismatch', { installments: lines('2026-05-10 300') }],
    ['schedule_sum_mismatch', { installments: lines('2026-05-10 1', '2026-06-10 1', '2026-07-10 1') }],
    ['activity_not_found', { activityId: MISSING }],
    ['advance_amount_too_large', { refundShares: [owes('Lea', '200', false), owes('Marc', '101', false)] }],
    // Half the total takes 50 of each installment of 100: 60 more is too much.
    ['advance_amount_too_large', { refundShares: [owes('Lea', '150', false), owes('Marc', '60', true)] }],
    ['share_debtor_repeated', { refundShares: [owes('Lea', '10', false), owes('Lea', '10', true)] }],
  ]
  for (const [code, more] of refused)
    await assert.rejects(createFinancing(person, sofa(account.id, more)), refusal(code), JSON.stringify(more))
  assert.deepEqual(await known(), before)
  assert.equal(await recorded(), 0)
})

test('a financing needs a total or a schedule, of a length it can have', async () => {
  const { account } = await belongings(person)
  const { totalAmount: _, ...withoutTotal } = sofa(account.id)
  await assert.rejects(createFinancing(person, withoutTotal), refusal('financing_needs_amount'))

  const tooMany = Array.from({ length: 1601 }, () => ({ dueOn: '2026-05-10', amount: '1' }))
  const refused: [RefusalCode, Record<string, unknown>][] = [
    ['schedule_too_long', { installmentsTotal: 1601 }],
    ['schedule_too_long', { installmentsTotal: 1600, installments: tooMany }],
    ['invalid_input', { installmentsTotal: 0 }],
    // Four hundred installments of a euro would be of nothing.
    ['bad_amount', { totalAmount: '1', installmentsTotal: 400 }],
    ['bad_amount', { installments: lines('2026-05-10 300', '2026-06-10 0', '2026-07-10 0') }],
    ['bad_day', { installments: lines('2026-02-31 100', '2026-06-10 100', '2026-07-10 100') }],
    ['bad_period', { periodCount: 121 }],
    ['bad_label', { label: 'x'.repeat(201) }],
  ]
  for (const [code, more] of refused)
    await assert.rejects(
      createFinancing(person, { ...sofa(account.id), ...more } as Input),
      refusal(code),
      JSON.stringify(more).slice(0, 80),
    )
  assert.equal(await recorded(), 0)

  const longest = await createFinancing(
    person,
    sofa(account.id, { totalAmount: '1600', installmentsTotal: 1600, periodUnit: 'week' }),
  )
  assert.equal(longest.commitment.installmentsTotal, 1600)
})
