import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import type { HistoryFetcher } from '@abacus/market'
import { db } from '../src/db/client.ts'
import { DomainError } from '../src/domain/errors.ts'
import { createActivity } from '../src/services/catalog.ts'
import { changeAmount, confirmNextOccurrence, createSubscription } from '../src/services/commitments.ts'
import { NO_RATES, readRates } from '../src/services/fx.ts'
import { declareInvoice, settleInvoice } from '../src/services/invoices.ts'
import { correctMovement } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'
import { createAccount, createActor, declareMovement, listMovements } from './ledger.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

/** Any id nothing carries. */
const NOBODY = '00000000-0000-4000-8000-000000000000'

const rejects = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (e: DomainError) => e.code === code)

/** A close a day for a year up to today: any recent day has its own rate. */
function yearOfCloses(price = '0.9') {
  return Array.from({ length: 365 }, (_, ago) => ({
    quotedOn: new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10),
    price,
  }))
}

const daysAgo = (days: number) => yearOfCloses()[days]!.quotedOn

const quiet: HistoryFetcher = async () => yearOfCloses()

/** How many connections of this database hold a transaction open while waiting for their client. */
async function openTransactions(): Promise<number> {
  const [row] = await db()<{ open: number }[]>`
    select count(*)::int as open from pg_stat_activity
    where datname = current_database() and state like 'idle in transaction%'
  `
  return row!.open
}

/** A source that notes, each time it is asked, how many transactions wait for its answer. */
function watchedSource() {
  const open: number[] = []
  const history: HistoryFetcher = async () => {
    open.push(await openTransactions())
    return yearOfCloses()
  }
  return { open, history }
}

/** Drops every stored rate, so the next gesture has to ask the source. */
async function forgetRates(): Promise<void> {
  await db()`delete from market.instrument where kind = 'currency'`
}

async function seedLedger() {
  const user = await seedUser()
  const checking = await createAccount({ userId: user, name: 'Checking', behavior: 'payment' })
  const shop = await createActor(user, { name: 'Shop' })
  return { user, checking, shop }
}

type Ledger = Awaited<ReturnType<typeof seedLedger>>

const expense = ({ checking, shop }: Ledger) => ({
  happenedOn: daysAgo(10),
  amount: 100,
  currency: 'USD',
  sourceAccountId: checking.id,
  targetActorId: shop.id,
})

const subscription = ({ checking, shop }: Ledger, currency = 'USD') => ({
  label: 'US SaaS',
  actorId: shop.id,
  accountId: checking.id,
  amount: 10,
  currency,
  periodUnit: 'month' as const,
  firstDueOn: daysAgo(10),
})

test('each distinct need is read once, whatever the case of its code', async () => {
  const asked: string[] = []
  // One close a call, for the day the need is about: no call can serve two needs.
  const days = [daysAgo(200), daysAgo(100)]
  const history: HistoryFetcher = async (_source, reference) => {
    asked.push(reference)
    return [{ quotedOn: days[asked.length - 1]!, price: `0.${asked.length}` }]
  }

  const rates = await readRates(
    [
      { currency: 'USD', on: days[0]! },
      { currency: 'usd', on: days[0]! },
      { currency: 'USD', on: days[1]! },
    ],
    history,
  )
  assert.deepEqual(asked, ['USDEUR=X', 'USDEUR=X'])
  assert.equal(Number(rates('usd', days[0]!).value), 0.1)
  assert.equal(Number(rates('USD', days[1]!).value), 0.2)
})

test('reading rates never refuses: the refusal waits for whoever asks for that rate', async () => {
  const on = daysAgo(3)
  const rates = await readRates(
    [
      { currency: 'USD', on },
      { currency: 'dollars', on },
    ],
    quiet,
  )
  const unknown = await readRates([{ currency: 'XXX', on }], async () => [])

  const refuses = (ask: () => unknown, code: string) =>
    assert.throws(ask, (e) => e instanceof DomainError && e.code === code)
  assert.equal(Number(rates('USD', on).value), 0.9)
  refuses(() => rates('dollars', on), 'bad_currency')
  refuses(() => unknown('XXX', on), 'no_exchange_rate')
  // Neither the day nor the currency was read.
  refuses(() => rates('USD', daysAgo(4)), 'rate_not_read')
  refuses(() => NO_RATES('USD', on), 'rate_not_read')
})

test('once a rate is refused the source is left alone, and the stored closes still answer', async () => {
  // Stored: a close on day 50, and nothing after it.
  await readRates([{ currency: 'USD', on: daysAgo(50) }], async () => yearOfCloses().slice(50))
  let asked = 0
  const down: HistoryFetcher = async () => {
    asked += 1
    throw new Error('the source is down')
  }

  const rates = await readRates(
    [10, 20, 45, 60].map((days) => ({ currency: 'USD', on: daysAgo(days) })),
    down,
  )
  assert.equal(asked, 1)
  const refuses = (days: number, code: string) =>
    assert.throws(
      () => rates('USD', daysAgo(days)),
      (e: DomainError) => e.code === code,
    )
  refuses(10, 'no_exchange_rate')
  // Never asked for: nothing says it has no rate.
  refuses(20, 'rate_not_read')
  // Five days after the last close, then on a day that has its own.
  assert.equal(rates('USD', daysAgo(45)).on, daysAgo(50))
  assert.equal(rates('USD', daysAgo(60)).on, daysAgo(60))
})

test('the source is asked with no transaction open: settleInvoice', async () => {
  const { user, checking, shop } = await seedLedger()
  const activity = await createActivity(user, { name: 'Consulting' })
  await db()`update activity set kind = 'business' where id = ${activity.id}`
  const invoice = await declareInvoice(user, {
    activityId: activity.id,
    actorId: shop.id,
    issuedOn: daysAgo(20),
    baseAmount: 1000,
    currency: 'USD',
  })

  // It takes no source of its own, so the real one is played at its address.
  const open: number[] = []
  const server = createServer(async (_request, response) => {
    open.push(await openTransactions())
    const closes = yearOfCloses()
    const result = {
      meta: { currency: 'EUR' },
      timestamp: closes.map(({ quotedOn }) => Date.parse(`${quotedOn}T12:00:00Z`) / 1000).reverse(),
      indicators: { adjclose: [{ adjclose: closes.map(({ price }) => Number(price)) }] },
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ chart: { result: [result], error: null } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = process.env.ABACUS_MARKET_YAHOO_URL
  process.env.ABACUS_MARKET_YAHOO_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const { movement } = await settleInvoice(user, invoice.id, { accountId: checking.id, date: daysAgo(5) })
    assert.equal(movement.amount, '900.00')
    assert.equal(movement.originalAmount, '1000.00')
    assert.deepEqual(open, [0])
  } finally {
    process.env.ABACUS_MARKET_YAHOO_URL = address
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('an unknown currency does not hide the refusal that came before it', async () => {
  const ledger = await seedLedger()
  const { user } = ledger
  const nothing: HistoryFetcher = async () => []

  await rejects(
    declareMovement(user, { ...expense(ledger), currency: 'XXX', cardId: NOBODY }, nothing),
    'card_not_found',
  )
  // Nor does it give way to the ones that came after.
  await rejects(
    declareMovement(user, { ...expense(ledger), currency: 'XXX', targetActorId: NOBODY }, nothing),
    'no_exchange_rate',
  )
})

test('no source is asked when the gesture needs no rate', async () => {
  const ledger = await seedLedger()
  const { user, checking } = ledger
  const savings = await createAccount({ userId: user, name: 'Savings', behavior: 'savings' })
  const declared = await declareMovement(user, expense(ledger), quiet)
  const paid = await createSubscription(user, subscription(ledger), quiet)
  await forgetRates()
  const { open, history } = watchedSource()

  await declareMovement(user, { ...expense(ledger), eurAmount: 91 }, history)
  await rejects(
    declareMovement(
      user,
      { ...expense(ledger), targetActorId: undefined, targetAccountId: savings.id },
      history,
    ),
    'transfer_stays_eur',
  )
  await correctMovement(user, declared.id, { amount: 90 }, history)
  await correctMovement(user, declared.id, { currency: 'USD', eurAmount: 91 }, history)
  await correctMovement(user, declared.id, { currency: 'EUR' }, history)
  await changeAmount(user, paid.id, 12, undefined, { currency: 'usd', history })
  await confirmNextOccurrence(user, paid.id, { eurAmount: 11 }, history)
  assert.equal((await listMovements(user, { accountId: checking.id })).length, 3)
  assert.deepEqual(open, [])
})
