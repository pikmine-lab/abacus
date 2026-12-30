import assert from 'node:assert/strict'
import { after, beforeEach, type TestContext, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  confirmOccurrence,
  contextFor,
  createAccount,
  createActor,
  createFinancing,
  financingSchedule,
  movements,
  Refusal,
  type RefusalCode,
  reviseSchedule,
} from '../index.ts'

/*
 * What the paid lines of a schedule in a foreign currency are worth once
 * revised: the rate of which day, read when, and what becomes of it when a
 * confirmation overtakes the revision.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const empty = () =>
  inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
    // The rates belong to nobody, and stay once read.
    await tx`delete from market.instrument where kind = 'currency'`
  })

let person: Context
let billed: { actor: { id: string }; accountId: string; currency: string }

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Shop' })
  billed = { accountId: checking.id, actor: { id: shop.id }, currency: 'USD' }
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const usd = (amount: string) => ({ amount, currency: 'USD' })
const eur = (amount: string) => ({ amount, currency: 'EUR' })

interface Close {
  quotedOn: string
  price: number
}

/** The days the lines are due, far enough apart for no close to serve two of them. */
const DUE = ['2025-01-01', '2025-02-01', '2025-03-01'] as const
/** Each at a rate of its own: an amount says which day it was converted on. */
const CLOSES: Close[] = [
  { quotedOn: DUE[0], price: 0.5 },
  { quotedOn: DUE[1], price: 0.6 },
  { quotedOn: DUE[2], price: 0.7 },
]

/** The source answers with these closes from now on; gives the pairs it was asked for. */
function quoting(t: TestContext, closes: Close[], whileAsked: () => unknown = () => {}): string[] {
  const asked: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? ''))
    await whileAsked()
    const result = {
      meta: { currency: 'EUR' },
      timestamp: closes.map(({ quotedOn }) => Date.parse(`${quotedOn}T12:00:00Z`) / 1000),
      indicators: { adjclose: [{ adjclose: closes.map(({ price }) => price) }] },
    }
    return Response.json({ chart: { result: [result], error: null } })
  })
  return asked
}

/**
 * Three lines of 50 dollars, the first ones paid for the euros the bank took:
 * 40 each, which is the rate of none of their days. Leaves no rate behind.
 */
async function inDollars(t: TestContext, paidLines: number): Promise<string> {
  quoting(t, [{ quotedOn: person.today, price: 0.9 }])
  const { commitment } = await createFinancing(person, {
    ...billed,
    label: 'Gear',
    totalAmount: '150',
    installmentsTotal: 3,
    firstDueOn: DUE[0],
  })
  for (let line = 0; line < paidLines; line++)
    await confirmOccurrence(person, { id: commitment.id, eurAmount: '40' })
  t.mock.restoreAll()
  await db()`delete from market.instrument where kind = 'currency'`
  return commitment.id
}

type Line = Parameters<typeof reviseSchedule>[1]['installments'][number]

/** The schedule, each line changed as said. */
const revised = async (id: string, change: (line: Line, index: number) => Partial<Line>) =>
  (await financingSchedule(person, { id })).installments.map(({ id, dueOn, amount }, index) => {
    const line = { id, dueOn, amount: amount.amount }
    return { ...line, ...change(line, index) }
  })

/** What was paid, oldest first. */
const paid = async () =>
  (await movements(person, {})).movements
    .map(({ happenedOn, amount, original }) => [happenedOn, amount, original])
    .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))

/** How many connections of this database hold a transaction open while waiting for their client. */
async function openTransactions(): Promise<number> {
  const [row] = await db()<[{ open: number }]>`
    select count(*)::int as open from pg_stat_activity
    where datname = current_database() and state like 'idle in transaction%'
  `
  return row.open
}

test('the new amount of a paid line converts at the rate of its day, read with no transaction open', async (t) => {
  const id = await inDollars(t, 2)
  const open: number[] = []
  quoting(t, CLOSES, async () => open.push(await openTransactions()))

  const { commitment } = await reviseSchedule(person, {
    id,
    installments: await revised(id, (_, index) => (index === 1 ? { amount: '60' } : {})),
  })
  assert.deepEqual([commitment.totalAmount, commitment.amount], [usd('160.00'), usd('50.00')])
  // The line left as it was keeps the euros the bank took.
  assert.deepEqual(await paid(), [
    [DUE[0], eur('40.00'), usd('50.00')],
    [DUE[1], eur('36.00'), usd('60.00')],
  ])
  assert.deepEqual(open, [0])
})

test('moved with its amount, a paid line converts at the rate of the day it now states', async (t) => {
  const id = await inDollars(t, 1)
  quoting(t, CLOSES)
  await reviseSchedule(person, {
    id,
    installments: await revised(id, (_, index) => (index === 0 ? { dueOn: DUE[2], amount: '60' } : {})),
  })
  assert.deepEqual(await paid(), [[DUE[2], eur('42.00'), usd('60.00')]])
})

test('no source is asked for a day moved alone, a line still due or one that goes', async (t) => {
  const id = await inDollars(t, 2)
  const asked = quoting(t, CLOSES)
  const lines = await revised(id, (_, index) => (index === 0 ? { dueOn: '2025-01-03' } : { amount: '45' }))
  await reviseSchedule(person, { id, installments: [lines[0]!, lines[2]!] })

  // A bank does not convert again because a day was corrected.
  assert.deepEqual(await paid(), [['2025-01-03', eur('40.00'), usd('50.00')]])
  assert.deepEqual(asked, [])
})

test('a source that is down is asked once for several paid lines, and nothing is revised', async (t) => {
  const id = await inDollars(t, 3)
  const [schedule, movements] = [await financingSchedule(person, { id }), await paid()]
  const asked = quoting(t, [], () => {
    throw new Error('the source is down')
  })
  const installments = await revised(id, () => ({ amount: '60' }))

  await assert.rejects(reviseSchedule(person, { id, installments }), refusal('no_exchange_rate'))
  assert.deepEqual(asked, ['USDEUR=X'])
  assert.deepEqual([await financingSchedule(person, { id }), await paid()], [schedule, movements])

  // Refused for another reason first, it keeps that reason.
  await assert.rejects(
    reviseSchedule(person, { id, installments: [...installments, installments[0]!] }),
    refusal('installment_repeated'),
  )
})

test('a plan is revised even when one of its lines is confirmed elsewhere meanwhile', async (t) => {
  const id = await inDollars(t, 1)
  const installments = await revised(id, () => ({ amount: '60' }))
  // Paid while the rate of the first line is read: the second needs one as well.
  const asked = quoting(t, CLOSES, () =>
    asked.length === 1 ? confirmOccurrence(person, { id, eurAmount: '41' }) : undefined,
  )
  const { commitment } = await reviseSchedule(person, { id, installments })

  assert.deepEqual([commitment.totalAmount, commitment.nextDueOn], [usd('180.00'), DUE[2]])
  assert.deepEqual(await paid(), [
    [DUE[0], eur('30.00'), usd('60.00')],
    [DUE[1], eur('36.00'), usd('60.00')],
  ])
})
