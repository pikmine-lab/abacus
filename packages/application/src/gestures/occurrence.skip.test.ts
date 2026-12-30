import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { declareAsset } from '@abacus/core/services/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  cancelCommitment,
  contextFor,
  createAccount,
  createActor,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  Refusal,
  type RefusalCode,
  skipOccurrence,
} from '../index.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
/** One commitment of each kind, due from May 1st. */
let streaming: string
let sofa: string
let plan: string

beforeEach(async () => {
  await empty()
  for (const id of ['first', 'second'])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  person = await contextFor('first')
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const shop = await createActor(person, { name: 'Shop' })
  const fund = await declareAsset(person.userId, { name: 'Index fund' })
  const monthly = { accountId: checking.id, periodUnit: 'month' as const, firstDueOn: '2026-05-01' }
  const billed = { ...monthly, actor: { id: shop.id } }
  const idOf = async (declared: Promise<{ commitment: { id: string } }>) => (await declared).commitment.id
  streaming = await idOf(createSubscription(person, { ...billed, label: 'Streaming', amount: '13.49' }))
  sofa = await idOf(
    createFinancing(person, { ...billed, label: 'Sofa', totalAmount: '300', installmentsTotal: 3 }),
  )
  plan = await idOf(
    createInvestmentPlan(person, {
      ...monthly,
      label: 'Monthly fund',
      targetAccountId: broker.id,
      asset: { id: fund.id },
      amount: '100',
    }),
  )
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal =
  (code: RefusalCode, values: Record<string, string> = {}) =>
  (error: unknown) => {
    assert.ok(error instanceof Refusal, String(error))
    assert.deepEqual([error.code, error.values], [code, values])
    return true
  }

const commitments = async () => [
  ...(await db()`select * from commitments.commitment order by id`),
  ...(await db()`select * from commitments.financing_installment order by id`),
]

test('an occurrence that will not happen is passed over: nothing is paid nor bought', async () => {
  for (const id of [streaming, plan]) {
    assert.deepEqual(await skipOccurrence(person, { id }), {
      skippedOn: '2026-05-01',
      nextDueOn: '2026-06-01',
    })
    assert.deepEqual(await skipOccurrence(person, { id, dueOn: '2026-06-01' }), {
      skippedOn: '2026-06-01',
      nextDueOn: '2026-07-01',
    })
  }
  assert.equal((await db()`select from ledger.movement`).length, 0)
  assert.equal((await db()`select from investment_operation`).length, 0)
})

test('what is owed by contract, over, already passed or not next is not skipped', async () => {
  const [line] = await db()<[{ id: string }]>`
    select id from commitments.financing_installment where commitment_id = ${sofa} order by position limit 1
  `
  await skipOccurrence(person, { id: streaming })
  await cancelCommitment(person, { id: plan, effectiveOn: '2026-05-15' })
  const next = { nextDueOn: '2026-06-01' }
  const before = await commitments()

  for (const [said, refused] of [
    [{ id: sofa }, refusal('cannot_skip_financing')],
    [{ id: sofa, dueOn: '2026-05-01', installmentId: line.id }, refusal('cannot_skip_financing')],
    [{ id: plan }, refusal('cancelled')],
    [{ id: streaming, dueOn: '2026-05-01' }, refusal('occurrence_settled', next)],
    [{ id: streaming, dueOn: '2026-07-01' }, refusal('occurrence_not_next', next)],
  ] as const)
    await assert.rejects(skipOccurrence(person, said), refused)
  assert.deepEqual(await commitments(), before)
})

test('nobody skips an occurrence of someone else', async () => {
  const stranger = await contextFor('second')
  const before = await commitments()
  for (const id of [streaming, sofa, plan])
    await assert.rejects(skipOccurrence(stranger, { id }), refusal('commitment_not_found'))
  assert.deepEqual(await commitments(), before)
})

test('the same day skipped five times at once is passed once', async () => {
  const answers = await Promise.allSettled(
    Array.from({ length: 5 }, () => skipOccurrence(person, { id: streaming, dueOn: '2026-05-01' })),
  )
  assert.equal(answers.filter(({ status }) => status === 'fulfilled').length, 1)
  for (const answer of answers)
    if (answer.status === 'rejected')
      refusal('occurrence_settled', { nextDueOn: '2026-06-01' })(answer.reason)
})

test('a commitment kept out of the bounds of today is still skipped', async () => {
  await db()`
    update commitments.commitment set label = ${'x'.repeat(300)}, period_count = 1000 where id = ${streaming}
  `
  assert.equal((await skipOccurrence(person, { id: streaming })).nextDueOn, '2109-09-01')
})
