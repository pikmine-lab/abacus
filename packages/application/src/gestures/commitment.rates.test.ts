import assert from 'node:assert/strict'
import { after, beforeEach, type TestContext, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  type Context,
  changeCommitmentPrice,
  contextFor,
  createAccount,
  createFinancing,
  createSubscription,
  listActors,
  Refusal,
  type RefusalCode,
} from '../index.ts'

/*
 * A commitment in a foreign currency: its rate of the day is read when it is
 * declared or priced, before the transaction that writes it.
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

beforeEach(async () => {
  await empty()
  await db()`
    insert into auth_user (id, name, email, "emailVerified") values ('first', 'first', 'first@test.local', true)
  `
  person = await contextFor('first')
})
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

const MISSING = '00000000-0000-4000-8000-000000000000'

interface Close {
  quotedOn: string
  price: number
}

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

/** Someone with an account, and what they pay from it in dollars. */
async function inDollars() {
  const checking = await createAccount(person, { name: 'Checking', behavior: 'payment' })
  const billed = {
    actor: { name: 'Provider', create: true },
    accountId: checking.id,
    currency: 'USD',
    firstDueOn: person.today,
  }
  const subscription = { ...billed, label: 'Cloud', amount: '10', periodUnit: 'month' } as const
  const financing = { ...billed, label: 'Laptop', totalAmount: '150', installmentsTotal: 3 }
  return { subscription, financing }
}

const today = () => [{ quotedOn: person.today, price: 0.9 }]

const known = async () => (await listActors(person, {})).actors.map(({ name }) => name)

/** How many connections of this database hold a transaction open while waiting for their client. */
async function openTransactions(): Promise<number> {
  const [row] = await db()<[{ open: number }]>`
    select count(*)::int as open from pg_stat_activity
    where datname = current_database() and state like 'idle in transaction%'
  `
  return row.open
}

test('the source is asked with no transaction open', async (t) => {
  const { subscription, financing } = await inDollars()
  const { commitment } = await createSubscription(person, { ...subscription, currency: 'EUR' })
  const gestures = {
    'to declare a subscription': () => createSubscription(person, { ...subscription, currency: 'usd' }),
    'to declare a financing': () => createFinancing(person, financing),
    'to change a price': () =>
      changeCommitmentPrice(person, { id: commitment.id, amount: '12', currency: 'USD' }),
  }
  const open: number[] = []
  const asked = quoting(t, today(), async () => open.push(await openTransactions()))
  for (const [what, gesture] of Object.entries(gestures)) {
    await db()`delete from market.instrument where kind = 'currency'`
    assert.equal((await gesture()).commitment.amount.currency, 'USD', what)
  }
  assert.deepEqual(open, [0, 0, 0])
  assert.deepEqual(asked, ['USDEUR=X', 'USDEUR=X', 'USDEUR=X'])
})

test('no source is asked for euros, nor for a price in the same currency', async (t) => {
  const { subscription, financing } = await inDollars()
  quoting(t, today())
  const { commitment } = await createSubscription(person, subscription)
  await db()`delete from market.instrument where kind = 'currency'`
  t.mock.restoreAll()

  const asked = quoting(t, today())
  await createFinancing(person, { ...financing, currency: 'eur' })
  for (const said of [{ amount: '12' }, { amount: '13', currency: 'usd' }]) {
    const priced = await changeCommitmentPrice(person, { id: commitment.id, ...said })
    assert.deepEqual(priced.commitment.amount, { amount: `${said.amount}.00`, currency: 'USD' })
  }
  assert.deepEqual(asked, [])
})

test('a currency nobody quotes is refused in its turn, and leaves no actor', async (t) => {
  const { subscription, financing } = await inDollars()
  quoting(t, [])
  const unquoted = { currency: 'XXX' }
  await assert.rejects(
    createSubscription(person, { ...subscription, ...unquoted }),
    refusal('no_exchange_rate'),
  )
  // What comes before it answers first, and it does not give way to what comes after.
  await assert.rejects(
    createSubscription(person, { ...subscription, ...unquoted, accountId: MISSING }),
    refusal('account_not_found'),
  )
  const { totalAmount: _, ...withoutTotal } = financing
  await assert.rejects(createFinancing(person, { ...withoutTotal, ...unquoted }), refusal('no_exchange_rate'))
  assert.deepEqual(await known(), [])

  const { commitment } = await createSubscription(person, { ...subscription, currency: 'EUR' })
  await assert.rejects(
    changeCommitmentPrice(person, { id: commitment.id, amount: '12', ...unquoted }),
    refusal('no_exchange_rate'),
  )
})

test('a claim on the total of a financing is in euros', async (t) => {
  const { financing } = await inDollars()
  quoting(t, today())
  const share = { debtor: { name: 'Lea', create: true }, amount: '30' }
  await assert.rejects(
    createFinancing(person, { ...financing, refundShares: [{ ...share, perOccurrence: false }] }),
    refusal('claim_needs_eur'),
  )
  assert.deepEqual(await known(), [])
  await createFinancing(person, { ...financing, refundShares: [{ ...share, perOccurrence: true }] })
  assert.deepEqual(await known(), ['Lea', 'Provider'])
})
