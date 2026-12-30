import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import {
  type CalendarDate,
  closeDb,
  currentDay,
  db,
  defaultTimeZone,
  Refusal,
  type RefusalCode,
} from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import type { Rate } from './index.ts'
import {
  eurRatesFor,
  inEuros,
  latestRate,
  latestRates,
  rateOn,
  refreshRates,
  toEur,
  toEurSeries,
} from './rates.ts'
import type { HistoricalPrice, HistoryFetcher } from './sources.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

beforeEach(async () => {
  await db()`delete from market.instrument`
})
after(closeDb)

/** A pair history as Yahoo would hand it, and which pairs were asked for. */
function pairHistory(closes: HistoricalPrice[]) {
  const calls: string[] = []
  const history: HistoryFetcher = async (_source, reference) => {
    calls.push(reference)
    return closes
  }
  return { calls, history }
}

const down: HistoryFetcher = async () => {
  throw new Error('Yahoo answered 429')
}

const refused = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code
const usd = (value: string): Rate => ({ from: 'USD', to: 'EUR', value, on: '2026-01-02' }) as unknown as Rate
const storedPairs = async () => [
  ...(await db()`select price_source_ref, kind, symbol, name, currency from market.instrument`),
]

test('a USD rate with no loader injected comes from the local market', async () => {
  const today = currentDay(defaultTimeZone())
  assert.equal(Number((await rateOn(db(), 'USD', today)).value), 0.86)
})

test('a rate says what it converts, and the day of the close it was read from', async () => {
  const { history } = pairHistory([{ quotedOn: '2026-01-02', price: '0.9' }])
  assert.deepEqual(await rateOn(db(), 'usd', '2026-01-04', history), {
    from: 'USD',
    to: 'EUR',
    value: '0.90000000',
    on: '2026-01-02',
  })
  assert.deepEqual(await storedPairs(), [
    { priceSourceRef: 'USDEUR=X', kind: 'currency', symbol: 'USD', name: 'USD/EUR', currency: 'EUR' },
  ])
})

test('a close three days old answers without a call, an older one asks the source once', async () => {
  const { history, calls } = pairHistory([{ quotedOn: '2026-01-02', price: '0.9' }])
  await rateOn(db(), 'USD', '2026-01-02', history)
  assert.deepEqual(calls, ['USDEUR=X'])

  await rateOn(db(), 'USD', '2026-01-05', history)
  assert.equal(calls.length, 1)

  await rateOn(db(), 'USD', '2026-01-06', history)
  assert.equal(calls.length, 2)
})

test('a close seven days old still is the rate of a day, eight days is no rate', async () => {
  const { history } = pairHistory([{ quotedOn: '2026-01-02', price: '0.9' }])
  assert.equal((await rateOn(db(), 'USD', '2026-01-09', history)).on, '2026-01-02')
  await assert.rejects(rateOn(db(), 'USD', '2026-01-10', history), refused('no_exchange_rate'))
})

test('a source that is down leaves the stored closes answering', async () => {
  const { history } = pairHistory([{ quotedOn: '2026-01-02', price: '0.9' }])
  await rateOn(db(), 'USD', '2026-01-02', history)

  assert.equal((await rateOn(db(), 'USD', '2026-01-08', down)).value, '0.90000000')
  await assert.rejects(rateOn(db(), 'GBP', '2026-01-08', down), refused('no_exchange_rate'))
})

test('EUR and what is not three letters are no foreign currency, and no source is asked', async () => {
  const { history, calls } = pairHistory([{ quotedOn: '2026-01-02', price: '1' }])
  for (const code of ['EUR', 'eur', 'US', 'USDT', '', 'U$D'])
    await assert.rejects(rateOn(db(), code, '2026-01-02', history), refused('bad_currency'), code)
  assert.deepEqual(calls, [])
})

test('a code nobody quotes leaves nothing behind', async () => {
  await assert.rejects(
    rateOn(db(), 'XXX', '2026-01-02', pairHistory([]).history),
    refused('no_exchange_rate'),
  )
  await assert.rejects(rateOn(db(), 'XXX', '2026-01-02', down), refused('no_exchange_rate'))
  assert.deepEqual(await storedPairs(), [])
})

test('what is not a day has no rate', async () => {
  const { history } = pairHistory([{ quotedOn: '2026-01-02', price: '0.9' }])
  await assert.rejects(rateOn(db(), 'USD', '2026-02-30', history), refused('bad_day'))
  // Well written, it is the calendar it is missing from.
  await assert.rejects(rateOn(db(), 'USD', '2026-02-30', history), /2026-02-30.* calendar/)
})

test('the latest rate is the last stored close, however old, and never asks a source', async () => {
  assert.equal(await latestRate(db(), 'USD', '2026-01-02'), null)

  const { history } = pairHistory([
    { quotedOn: '2025-01-02', price: '0.8' },
    { quotedOn: '2025-01-03', price: '0.85' },
  ])
  await rateOn(db(), 'USD', '2025-01-02', history)
  assert.deepEqual(await latestRate(db(), 'usd', '2026-01-02'), {
    from: 'USD',
    to: 'EUR',
    value: '0.85000000',
    on: '2025-01-03',
  })
  assert.equal((await latestRate(db(), 'USD', '2025-01-02'))?.value, '0.80000000')
  assert.equal(await latestRate(db(), 'USD', '2025-01-01'), null)
})

test('an amount converts exactly, then rounds to the cent, the half away from zero', () => {
  assert.equal(toEur(99, usd('0.90000000')), 89.1)
  // 2.135 exactly: as floating-point numbers the product falls just under, and rounded down.
  assert.equal(toEur(70, usd('0.0305')), 2.14)
  assert.equal(toEur(-70, usd('0.0305')), -2.14)
})

test('an amount JavaScript writes with an exponent converts like any other', () => {
  assert.equal(toEur(0.0000001, usd('0.9')), 0)
  assert.equal(toEur(1e21, usd('0.5')), 5e20)
  assert.equal(toEur(Number.NaN, usd('0.9')), Number.NaN)
  assert.equal(toEur(Number.POSITIVE_INFINITY, usd('0.9')), Number.POSITIVE_INFINITY)
})

test('a price converts exactly and is not rounded', () => {
  assert.equal(inEuros('1.23456789', usd('0.12345678')), '0.1524157763907942')
  assert.equal(inEuros('8e-7', usd('0.5')), '0.0000004')
})

test('each close converts at the rate of its own day, and a day without a rate is skipped', () => {
  const rates = [
    { quotedOn: '2026-08-21' as CalendarDate, price: '0.85' },
    { quotedOn: '2026-08-14' as CalendarDate, price: '0.8' },
  ]
  const closes = [
    { quotedOn: '2026-08-21', price: '100' },
    // Three days after the last rate, then four: the second has none.
    { quotedOn: '2026-08-17', price: '100' },
    { quotedOn: '2026-08-18', price: '100' },
    // Before the first rate.
    { quotedOn: '2026-08-13', price: '100' },
  ]
  assert.deepEqual(
    toEurSeries(closes, rates, usd('0').from).map(({ quotedOn, price }) => [quotedOn, Number(price)]),
    [
      ['2026-08-17', 80],
      ['2026-08-21', 85],
    ],
  )
  assert.deepEqual(toEurSeries(closes, [], usd('0').from), [])
})

test('the closes of a pair are fetched once they go back a month, and read from the base after that', async () => {
  const { history, calls } = pairHistory([
    { quotedOn: '2026-01-05', price: '0.91' },
    { quotedOn: '2026-01-02', price: '0.9' },
  ])
  const closes = [
    { quotedOn: '2026-01-02', price: '0.90000000' },
    { quotedOn: '2026-01-05', price: '0.91000000' },
  ]
  const { from } = usd('0')
  assert.deepEqual([...(await eurRatesFor(db(), from, history))], closes)
  assert.deepEqual([...(await eurRatesFor(db(), from, history))], closes)
  assert.deepEqual(calls, ['USDEUR=X'])

  assert.deepEqual(await eurRatesFor(db(), 'GBP' as typeof from, pairHistory([]).history), [])
})

/** What `run` sends to the database, the driver's own type lookup aside. */
async function queriesOf(run: () => Promise<unknown>): Promise<number> {
  const { options } = db()
  const { debug } = options
  let sent = 0
  options.debug = (_connection, query) => {
    if (!query.includes('pg_catalog.pg_type')) sent += 1
  }
  try {
    await run()
    return sent
  } finally {
    options.debug = debug
  }
}

/** A history per pair, one close each on the given day, and which pairs were asked for. */
function historyOn(quotedOn: string) {
  return pairHistory([{ quotedOn, price: '0.9' }])
}

test('the last rates of several currencies are read at once, one with none stored is absent', async () => {
  await rateOn(db(), 'USD', '2026-01-02', historyOn('2026-01-02').history)
  await rateOn(db(), 'GBP', '2026-01-02', historyOn('2026-01-02').history)

  const rates = await latestRates(db(), ['usd', 'GBP', 'CHF'], '2026-03-01')
  assert.deepEqual([...rates.keys()].toSorted(), ['GBP', 'USD'])
  assert.deepEqual(rates.get('USD'), await latestRate(db(), 'USD', '2026-03-01'))
  assert.deepEqual(await latestRates(db(), ['USD'], '2026-01-01'), new Map())
  assert.deepEqual(await latestRates(db(), [], '2026-03-01'), new Map())
})

test('a refresh asks for the currencies without a rate of the last three days, and no other', async () => {
  await rateOn(db(), 'USD', '2026-01-02', historyOn('2026-01-02').history)
  await rateOn(db(), 'GBP', '2025-12-30', historyOn('2025-12-30').history)
  const { history, calls } = historyOn('2026-01-05')

  await refreshRates(db(), ['usd', 'GBP', 'CHF', 'EUR', 'nope'], '2026-01-05', history)
  assert.deepEqual(calls.toSorted(), ['CHFEUR=X', 'GBPEUR=X'])
  assert.equal((await latestRate(db(), 'GBP', '2026-01-05'))?.on, '2026-01-05')

  calls.length = 0
  await refreshRates(db(), ['USD', 'GBP', 'CHF'], '2026-01-05', history)
  assert.deepEqual(calls, [])
})

test('a refresh costs one query however many currencies are up to date', async () => {
  const codes = ['USD', 'GBP', 'CHF', 'CAD', 'JPY', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK']
  for (const code of codes) await rateOn(db(), code, '2026-01-02', historyOn('2026-01-02').history)
  const { history } = historyOn('2026-01-02')

  assert.equal(await queriesOf(() => refreshRates(db(), codes.slice(0, 1), '2026-01-03', history)), 1)
  assert.equal(await queriesOf(() => refreshRates(db(), codes, '2026-01-03', history)), 1)
})

test('a source that is down is asked once, and a refresh neither refuses nor fails', async () => {
  await rateOn(db(), 'USD', '2026-01-02', historyOn('2026-01-02').history)
  let calls = 0
  const failing: HistoryFetcher = async () => {
    calls += 1
    throw new Error('Yahoo answered 429')
  }

  await refreshRates(db(), ['USD', 'GBP', 'CHF'], '2026-01-20', failing)
  assert.equal(calls, 1)
  assert.equal((await latestRate(db(), 'USD', '2026-01-20'))?.on, '2026-01-02')
  await refreshRates(db(), ['USD'], 'someday', failing)
  assert.equal(calls, 1)
})

test('a currency the source stopped quoting does not keep the others from being asked', async () => {
  await rateOn(db(), 'CHF', '2025-06-02', historyOn('2025-06-02').history)
  await rateOn(db(), 'USD', '2026-01-02', historyOn('2026-01-02').history)
  const asked: string[] = []
  const history: HistoryFetcher = async (_source, reference) => {
    asked.push(reference)
    if (reference === 'CHFEUR=X') throw new Error('Yahoo answered 404')
    return [{ quotedOn: '2026-01-20', price: '0.9' }]
  }

  await refreshRates(db(), ['CHF', 'USD'], '2026-01-20', history)
  assert.deepEqual(asked, ['USDEUR=X', 'CHFEUR=X'])
})
