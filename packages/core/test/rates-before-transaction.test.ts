import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import type { HistoryFetcher } from '@abacus/market'
import { db } from '../src/db/client.ts'
import { DomainError } from '../src/domain/errors.ts'
import { addPeriod } from '../src/domain/period.ts'
import { closeAccount, createAccount } from '../src/services/accounts.ts'
import { createActor } from '../src/services/actors.ts'
import { createActivity } from '../src/services/catalog.ts'
import {
  changeAmount,
  confirmNextOccurrence,
  createFinancing,
  createSubscription,
  financingSchedule,
  reviseSchedule,
} from '../src/services/commitments.ts'
import { NO_RATES, readRates } from '../src/services/fx.ts'
import { declareInvoice, settleInvoice } from '../src/services/invoices.ts'
import { correctMovement, declareMovement, listMovements } from '../src/services/movements.ts'
import { seedUser, setupDb, teardownDb, truncateAll } from './helpers.ts'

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

async function storedCloses(): Promise<number> {
  const [row] = await db()<{ closes: number }[]>`select count(*)::int as closes from market.instrument_price`
  return row!.closes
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

const financing = ({ checking, shop }: Ledger) => ({
  label: 'US gear x3',
  actorId: shop.id,
  accountId: checking.id,
  installmentsTotal: 3,
  totalAmount: 150,
  currency: 'USD',
  firstDueOn: daysAgo(100),
})

/** The plan of a financing, its paid lines at a new amount. */
async function revisedPlan(user: string, id: string) {
  const lines = await financingSchedule(user, id)
  return lines.map(({ id, dueOn, movementId }) => ({ id, dueOn, amount: movementId ? 60 : 50 }))
}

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

/** Each gesture that converts, set up in dollars; it hands back the gesture itself. */
const GESTURES: Record<string, (ledger: Ledger) => Promise<(history: HistoryFetcher) => Promise<unknown>>> = {
  declareMovement: async (ledger) => (history) => declareMovement(ledger.user, expense(ledger), history),
  correctMovement: async (ledger) => {
    const { id } = await declareMovement(ledger.user, expense(ledger), quiet)
    return (history) => correctMovement(ledger.user, id, { amount: 80, currency: 'USD' }, history)
  },
  createSubscription: async (ledger) => (history) =>
    createSubscription(ledger.user, subscription(ledger), history),
  createFinancing: async (ledger) => (history) => createFinancing(ledger.user, financing(ledger), history),
  changeAmount: async (ledger) => {
    const { id } = await createSubscription(ledger.user, subscription(ledger, 'EUR'))
    return (history) => changeAmount(ledger.user, id, 12, undefined, { currency: 'USD', history })
  },
  'confirmNextOccurrence, on a subscription': async (ledger) => {
    const { id } = await createSubscription(ledger.user, subscription(ledger), quiet)
    return (history) => confirmNextOccurrence(ledger.user, id, {}, history)
  },
  'confirmNextOccurrence, on a financing': async (ledger) => {
    const { id } = await createFinancing(ledger.user, financing(ledger), quiet)
    await confirmNextOccurrence(ledger.user, id, {}, quiet)
    return (history) => confirmNextOccurrence(ledger.user, id, {}, history)
  },
  reviseSchedule: async (ledger) => {
    const { id } = await createFinancing(ledger.user, financing(ledger), quiet)
    await confirmNextOccurrence(ledger.user, id, {}, quiet)
    await confirmNextOccurrence(ledger.user, id, {}, quiet)
    const lines = await revisedPlan(ledger.user, id)
    return (history) => reviseSchedule(ledger.user, id, lines, history)
  },
}

for (const [name, setUp] of Object.entries(GESTURES))
  test(`the source is asked with no transaction open: ${name}`, async () => {
    const gesture = await setUp(await seedLedger())
    await forgetRates()
    const { open, history } = watchedSource()

    await gesture(history)
    assert.deepEqual(open, [0])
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

test('a refused gesture writes no movement and keeps the closes it read', async () => {
  const ledger = await seedLedger()
  await closeAccount(ledger.user, ledger.checking.id, daysAgo(20))

  await rejects(declareMovement(ledger.user, expense(ledger), quiet), 'account_closed')
  assert.deepEqual(await listMovements(ledger.user), [])
  assert.equal(await storedCloses(), 365)
})

test('an unknown currency does not hide the refusal that came before it', async () => {
  const ledger = await seedLedger()
  const { user, checking, shop } = ledger
  const nothing: HistoryFetcher = async () => []

  await rejects(
    declareMovement(user, { ...expense(ledger), currency: 'XXX', cardId: NOBODY }, nothing),
    'card_not_found',
  )
  await rejects(
    createSubscription(user, { ...subscription(ledger, 'XXX'), actorId: NOBODY }, nothing),
    'actor_not_found',
  )
  // Nor does it give way to the ones that came after.
  await rejects(
    declareMovement(user, { ...expense(ledger), currency: 'XXX', targetActorId: NOBODY }, nothing),
    'no_exchange_rate',
  )
  await rejects(
    createFinancing(
      user,
      {
        label: 'Gear',
        actorId: shop.id,
        accountId: checking.id,
        installmentsTotal: 2,
        currency: 'dollars',
        firstDueOn: daysAgo(1),
      },
      nothing,
    ),
    'bad_currency',
  )
})

test('revising several paid lines asks a source that is down once, and changes nothing', async () => {
  const ledger = await seedLedger()
  const { user } = ledger
  const { id } = await createFinancing(user, financing(ledger), quiet)
  for (let paid = 0; paid < 3; paid++) await confirmNextOccurrence(user, id, {}, quiet)
  const plan = await financingSchedule(user, id)
  const paid = await listMovements(user)
  await forgetRates()
  let asked = 0
  const down: HistoryFetcher = async () => {
    asked += 1
    throw new Error('the source is down')
  }

  const lines = await revisedPlan(user, id)
  await rejects(reviseSchedule(user, id, lines, down), 'no_exchange_rate')
  assert.equal(asked, 1)
  assert.deepEqual(await financingSchedule(user, id), plan)
  assert.deepEqual(await listMovements(user), paid)

  // Refused for another reason first, it keeps that reason.
  await rejects(
    reviseSchedule(user, id, [...lines, { id: NOBODY, dueOn: daysAgo(1), amount: 1 }], down),
    'installment_not_found',
  )
})

test('no source is asked when the gesture needs no rate', async () => {
  const ledger = await seedLedger()
  const { user, checking } = ledger
  const savings = await createAccount({ userId: user, name: 'Savings', behavior: 'savings' })
  const declared = await declareMovement(user, expense(ledger), quiet)
  const plan = await createFinancing(user, financing(ledger), quiet)
  await confirmNextOccurrence(user, plan.id, {}, quiet)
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
  const lines = await financingSchedule(user, plan.id)
  await reviseSchedule(
    user,
    plan.id,
    lines.map(({ id, dueOn, movementId, amount }, index) => ({
      id,
      dueOn: index === 0 ? daysAgo(99) : dueOn,
      amount: movementId ? Number(amount) : 40,
    })),
    history,
  )
  assert.equal((await listMovements(user, { accountId: checking.id })).length, 4)
  assert.deepEqual(open, [])
})

/** The closes of a year, each day at its own rate: an amount says which day it was converted on. */
const RISING = yearOfCloses().map((close, ago) => ({ ...close, price: String(0.5 + ago / 1000) }))
const rising: HistoryFetcher = async () => RISING
const eurosOn = (day: string, amount: number) =>
  (amount * Number(RISING.find(({ quotedOn }) => quotedOn === day)!.price)).toFixed(2)

/** A source that keeps its answer until told, once this many gestures wait for it. */
function heldSource(gestures = 1) {
  const reached = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  let waiting = 0
  const history: HistoryFetcher = async () => {
    waiting += 1
    if (waiting === gestures) reached.resolve()
    await answer.promise
    return RISING
  }
  return { history, reached: reached.promise, answer: answer.resolve }
}

/** Starts a gesture, does something else for good while its rates are read, then lets it go on. */
async function overtaken<T>(
  gesture: (history: HistoryFetcher) => Promise<T>,
  elsewhere: () => Promise<unknown>,
): Promise<T> {
  await forgetRates()
  const source = heldSource()
  const result = gesture(source.history)
  await Promise.race([source.reached, result])
  await elsewhere()
  source.answer()
  return await result
}

const written = async (user: string) =>
  (await listMovements(user))
    .map(({ happenedOn, amount, originalAmount }) => ({ happenedOn, amount, originalAmount }))
    .sort((a, b) => (a.happenedOn < b.happenedOn ? -1 : 1))

const dueDays = (first: string, count: number) =>
  Array.from({ length: count }, (_, index) => addPeriod(first, 'month', index))

test('an occurrence confirmed elsewhere while its rate was read lets the next one be confirmed', async () => {
  const ledger = await seedLedger()
  const { user } = ledger
  const [first, second] = dueDays(daysAgo(200), 2) as [string, string]
  const { id } = await createSubscription(user, { ...subscription(ledger), firstDueOn: first }, quiet)

  const { movement } = await overtaken(
    (history) => confirmNextOccurrence(user, id, {}, history),
    () => confirmNextOccurrence(user, id, {}, rising),
  )
  assert.equal(movement.happenedOn, second)
  assert.deepEqual(
    await written(user),
    [first, second].map((day) => ({ happenedOn: day, amount: eurosOn(day, 10), originalAmount: '10.00' })),
  )
})

test('five confirmations sent at once settle five occurrences, each at its own rate', async () => {
  const ledger = await seedLedger()
  const { user } = ledger
  const days = dueDays(daysAgo(200), 5)
  const { id } = await createSubscription(user, { ...subscription(ledger), firstDueOn: days[0]! }, quiet)
  await forgetRates()
  const source = heldSource(5)

  const confirmations = Promise.all(days.map(() => confirmNextOccurrence(user, id, {}, source.history)))
  await Promise.race([source.reached, confirmations])
  source.answer()
  await confirmations
  assert.deepEqual(
    await written(user),
    days.map((day) => ({ happenedOn: day, amount: eurosOn(day, 10), originalAmount: '10.00' })),
  )
})

test('a plan is revised even when one of its lines is confirmed elsewhere meanwhile', async () => {
  const ledger = await seedLedger()
  const { user } = ledger
  const { id } = await createFinancing(user, financing(ledger), quiet)
  await confirmNextOccurrence(user, id, {}, quiet)
  const plan = await financingSchedule(user, id)

  const revised = await overtaken(
    (history) =>
      reviseSchedule(
        user,
        id,
        plan.map(({ id, dueOn }) => ({ id, dueOn, amount: 60 })),
        history,
      ),
    () => confirmNextOccurrence(user, id, {}, rising),
  )
  assert.equal(revised.totalAmount, '180.00')
  assert.deepEqual(
    await written(user),
    plan
      .slice(0, 2)
      .map(({ dueOn }) => ({ happenedOn: dueOn, amount: eurosOn(dueOn, 60), originalAmount: '60.00' })),
  )
})

test('a currency is corrected even when the day of the movement is corrected elsewhere meanwhile', async () => {
  const ledger = await seedLedger()
  const { user } = ledger
  const { id } = await declareMovement(user, expense(ledger), quiet)

  const corrected = await overtaken(
    (history) => correctMovement(user, id, { amount: 40, currency: 'GBP' }, history),
    () => correctMovement(user, id, { happenedOn: daysAgo(30) }),
  )
  assert.equal(corrected.originalCurrency, 'GBP')
  // The day corrected elsewhere stands, and the rate is the one of that day.
  assert.deepEqual(await written(user), [
    { happenedOn: daysAgo(30), amount: eurosOn(daysAgo(30), 40), originalAmount: '40.00' },
  ])
})

test('a gesture overtaken each time it starts again is refused for that reason, and writes nothing', async () => {
  const ledger = await seedLedger()
  const { user } = ledger
  // Far enough apart for no close to serve two of them.
  const dayOf = (turn: number) => daysAgo(350 - 10 * turn)
  const { id } = await createSubscription(user, { ...subscription(ledger), firstDueOn: dayOf(0) }, quiet)
  await forgetRates()
  const open: number[] = []
  const history: HistoryFetcher = async () => {
    open.push(await openTransactions())
    await db()`update commitment set next_due_on = ${dayOf(open.length)} where id = ${id}`
    return [{ quotedOn: dayOf(open.length - 1), price: '0.9' }]
  }

  await rejects(confirmNextOccurrence(user, id, {}, history), 'rate_not_read')
  assert.deepEqual(await listMovements(user), [])
  // Several confirmations sent at once each start again as many times as there are before them.
  assert.ok(open.length >= 12, `${open.length} tries`)
  assert.ok(open.every((transactions) => transactions === 0))
})
