import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { declareAsset } from '@abacus/core/services/investments'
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
  createInvestmentPlan,
  createSubscription,
  declareMovement,
  deleteMovement,
  financingSchedule,
  Refusal,
  reviseSchedule,
  skipOccurrence,
} from '../index.ts'

/*
 * Which movement paid which commitment is written twice for now: on the movement,
 * and among the payments of the commitments. Whatever a gesture does, both say
 * the same thing.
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
/** One commitment of each kind, due from January 10th. */
let rent: string
let sofa: string
let plan: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
  account = (await createAccount(person, { name: 'Everyday', behavior: 'payment' })).id
  shop = (await createActor(person, { name: 'Shop' })).id
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const fund = await declareAsset(person.userId, { name: 'House share' })
  const monthly = { accountId: account, periodUnit: 'month' as const, firstDueOn: '2026-01-10' }
  const billed = { ...monthly, actor: { id: shop } }
  const idOf = async (declared: Promise<{ commitment: { id: string } }>) => (await declared).commitment.id
  rent = await idOf(createSubscription(person, { ...billed, label: 'Rent', amount: '900' }))
  sofa = await idOf(
    createFinancing(person, { ...billed, label: 'Sofa', totalAmount: '300', installmentsTotal: 3 }),
  )
  plan = await idOf(
    createInvestmentPlan(person, {
      ...monthly,
      label: 'House',
      targetAccountId: broker.id,
      asset: { id: fund.id },
      amount: '50',
    }),
  )
})
after(async () => {
  await empty()
  await closeDb()
})

/** Every movement tied to a commitment, in one place or the other, with what each says. */
const links = async () => [
  ...(await db()`
    select coalesce(m.id, p.movement_id) as movement, m.commitment_id as on_movement, p.commitment_id as on_payment
    from ledger.movement m full join commitments.payment p on p.movement_id = m.id
    where m.commitment_id is not null or p.commitment_id is not null
    order by m.happened_on, m.id
  `),
]
const link = (movement: string, commitment: string) => ({
  movement,
  onMovement: commitment,
  onPayment: commitment,
})

type Said = Omit<Parameters<typeof confirmOccurrence>[1], 'id'>

const confirmed = async (id: string, said: Said = {}) =>
  (await confirmOccurrence(person, { id, ...said })).movement.id

test('an occurrence confirmed is tied in both places, whatever the kind of commitment', async () => {
  assert.deepEqual(
    [
      link(await confirmed(rent), rent),
      link(await confirmed(sofa, { happenedOn: '2026-01-11' }), sofa),
      link(await confirmed(plan, { happenedOn: '2026-01-12', quantity: '1' }), plan),
    ],
    await links(),
  )
})

test('an occurrence skipped or refused, and a movement of its own, tie nothing', async () => {
  await skipOccurrence(person, { id: rent })
  await assert.rejects(
    confirmed(plan),
    (error: unknown) => error instanceof Refusal && error.code === 'needs_quantity',
  )
  await declareMovement(person, {
    happenedOn: '2026-01-10',
    amount: '900',
    sourceAccountId: account,
    targetActor: { id: shop },
  })
  assert.deepEqual(await links(), [])
})

test('a correction keeps the link in both places, and a deletion takes both away', async () => {
  const [first, second] = [await confirmed(rent), await confirmed(sofa, { happenedOn: '2026-01-11' })]
  await correctMovement(person, { id: first, amount: '910' })
  await correctMovement(person, { id: second, amount: '90' })
  assert.deepEqual(await links(), [link(first, rent), link(second, sofa)])

  await deleteMovement(person, { id: second })
  assert.deepEqual(await links(), [link(first, rent)])
  await deleteMovement(person, { id: first })
  assert.deepEqual(await links(), [])
})

test('a schedule revised keeps the links of the paid lines it keeps, and only those', async () => {
  const first = await confirmed(sofa)
  await confirmed(sofa)
  const [kept, , last] = (await financingSchedule(person, { id: sofa })).installments
  await reviseSchedule(person, {
    id: sofa,
    installments: [
      { id: kept!.id, dueOn: '2026-01-15', amount: '120' },
      { id: last!.id, dueOn: last!.dueOn, amount: '180' },
    ],
  })
  assert.deepEqual(await links(), [link(first, sofa)])
})
