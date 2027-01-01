import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { declareAsset } from '@abacus/core/services/investments'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  confirmOccurrence,
  contextFor,
  correctBalanceCheck,
  createAccount,
  createFinancing,
  createInvestmentPlan,
  deleteBalanceCheck,
  deleteMovement,
  financingSchedule,
  recordBalanceCheck,
  reviseSchedule,
  settleCheckGap,
} from '../index.ts'

/*
 * Four gestures delete a movement. Whichever does, the purchase it paid for stays,
 * with the money it moved inside its account, and names no movement any more.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })

let person: Context
let checking: string

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
  checking = (await createAccount(person, { name: 'Checking', behavior: 'payment' })).id
})
after(async () => {
  await empty()
  await closeDb()
})

/** A placement confirmed once: its transfer, and the purchase it paid for. */
async function placed(): Promise<string> {
  const broker = await createAccount(person, { name: 'Broker', behavior: 'investment' })
  const fund = await declareAsset(person.userId, { name: 'Fund' })
  const { commitment } = await createInvestmentPlan(person, {
    label: 'Monthly fund',
    accountId: checking,
    targetAccountId: broker.id,
    asset: { id: fund.id },
    amount: '100',
    periodUnit: 'month',
    firstDueOn: '2026-02-02',
  })
  return (await confirmOccurrence(person, { id: commitment.id, quantity: '2' })).movement.id
}

/** The purchase, and the entry of the ledger that says its money. */
const purchase = async () => {
  const [row] = await db()`
    select o.id, o.movement_id, o.quantity, o.amount, o.operated_on, e.id as entry_id, e.amount as moved
    from investments.investment_operation o join ledger.cash_entry e on e.id = o.cash_entry_id
  `
  return row ?? assert.fail('the purchase went with its movement, or its money did')
}

/** Says that a movement no placement made paid for the purchase: nothing in the base forbids it. */
const paidBy = (movementId: string) =>
  db()`update investments.investment_operation set movement_id = ${movementId}`

/** A check that is 30 below what the account holds once the placement left it, settled by an adjustment. */
async function adjusted() {
  const { id } = await recordBalanceCheck(person, {
    accountId: checking,
    checkedOn: '2026-02-28',
    declaredBalance: '-130',
  })
  const { movement } = await settleCheckGap(person, { checkId: id, actor: { name: 'Unknown', create: true } })
  return { id, movementId: movement.id }
}

const DELETIONS: Record<string, (transfer: string) => Promise<() => Promise<unknown>>> = {
  'movement.delete': async (transfer) => () => deleteMovement(person, { id: transfer }),
  'balance-check.delete': async () => {
    const { id, movementId } = await adjusted()
    await paidBy(movementId)
    return () => deleteBalanceCheck(person, { id })
  },
  'balance-check.correct': async () => {
    const { id, movementId } = await adjusted()
    await paidBy(movementId)
    // Observed at what the account held: nothing is left to adjust.
    return () => correctBalanceCheck(person, { id, declaredBalance: '-100' })
  },
  'financing.revise-schedule': async () => {
    const { commitment } = await createFinancing(person, {
      label: 'Sofa',
      actor: { name: 'Shop', create: true },
      accountId: checking,
      totalAmount: '300',
      installmentsTotal: 3,
      firstDueOn: '2026-01-10',
    })
    const { movement } = await confirmOccurrence(person, { id: commitment.id })
    await paidBy(movement.id)
    const [, ...due] = (await financingSchedule(person, { id: commitment.id })).installments
    const installments = due.map(({ id, dueOn, amount }) => ({ id, dueOn, amount: amount.amount }))
    return () => reviseSchedule(person, { id: commitment.id, installments })
  },
}

for (const [gesture, prepare] of Object.entries(DELETIONS))
  test(`${gesture} leaves the purchase its movement paid for, with its money and without the movement`, async () => {
    const remove = await prepare(await placed())
    const before = await purchase()
    assert.ok(before.movementId)
    await remove()
    assert.equal((await db()`select from ledger.movement where id = ${before.movementId}`).length, 0)
    assert.deepEqual(await purchase(), { ...before, movementId: null })
    assert.equal(before.moved, '-100.00')
  })
