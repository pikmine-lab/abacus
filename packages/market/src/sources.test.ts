import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { type Market, startMarket } from '@abacus/test-harness/market'
import { parseCoinGecko, parseCoinGeckoHistory, parseYahoo, parseYahooHistory } from './sources.ts'

/**
 * The local market answers on the paths the app calls, in the shapes the app's
 * own parsers read: a fake that drifted from the real sources would let the
 * tests pass on data the app never sees.
 */

let market: Market
before(async () => {
  market = await startMarket()
})
after(() => market.close())

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${market.url}${path}`)
  return { status: response.status, body: await response.json() }
}

const today = new Date().toISOString().slice(0, 10)

test('a Yahoo quote of a known share parses to its price and currency', async () => {
  const { status, body } = await get('/v8/finance/chart/ACME?interval=1d&range=1d')
  assert.equal(status, 200)
  const quote = parseYahoo(body)
  assert.equal(quote.price, '180')
  assert.equal(quote.currency, 'USD')
  assert.equal(quote.kind, 'equity')
  assert.equal(quote.name, 'Acme Corporation')
})

test('a Yahoo quote of a known fund in euros parses as a fund', async () => {
  const quote = parseYahoo((await get('/v8/finance/chart/WRLD.PA?interval=1d&range=1d')).body)
  assert.equal(quote.price, '520')
  assert.equal(quote.currency, 'EUR')
  assert.equal(quote.kind, 'fund')
})

test('a Yahoo year of USD/EUR and GBP/EUR closes runs up to today, at a fixed rate', async () => {
  for (const [pair, rate] of [
    ['USDEUR=X', '0.86'],
    ['GBPEUR=X', '1.15'],
  ]) {
    const history = parseYahooHistory((await get(`/v8/finance/chart/${pair}?interval=1d&range=1y`)).body)
    assert.ok(history.length >= 360, `${pair}: ${history.length} closes`)
    assert.equal(history.at(-1)?.quotedOn, today)
    assert.ok(history.every((close) => close.price === rate))
  }
})

test('a Yahoo symbol nobody knows answers 404, as Yahoo does', async () => {
  const { status, body } = await get('/v8/finance/chart/NOPE?interval=1d&range=1d')
  assert.equal(status, 404)
  assert.equal((body as { chart: { result: unknown } }).chart.result, null)
})

test('a CoinGecko price of a known coin parses in euros, and an unknown id gets nothing', async () => {
  const quote = parseCoinGecko(
    (await get('/api/v3/simple/price?ids=bitcoin&vs_currencies=eur&include_last_updated_at=true')).body,
    'bitcoin',
  )
  assert.equal(quote.price, '60000')
  assert.equal(quote.currency, 'EUR')
  assert.deepEqual((await get('/api/v3/simple/price?ids=nope&vs_currencies=eur')).body, {})
})

test('a CoinGecko year of a known coin runs up to today, and an unknown coin answers 404', async () => {
  const history = parseCoinGeckoHistory(
    (await get('/api/v3/coins/bitcoin/market_chart?vs_currency=eur&days=365&interval=daily')).body,
  )
  assert.ok(history.length >= 360)
  assert.equal(history.at(-1)?.quotedOn, today)
  assert.equal((await get('/api/v3/coins/nope/market_chart?vs_currency=eur&days=365')).status, 404)
})

/** A source answer, frozen: parsing must not need the network to be tested. */
const YAHOO_PAYLOAD = {
  chart: {
    result: [
      {
        meta: {
          currency: 'EUR',
          symbol: 'CW8.PA',
          instrumentType: 'ETF',
          regularMarketPrice: 688.01,
          regularMarketTime: 1787326512,
          exchangeTimezoneName: 'Europe/Paris',
          currentTradingPeriod: { start: 1787295600, end: 1787326200 },
        },
      },
    ],
  },
}

test('a Yahoo answer parses to a price, its hour, and whether its venue was trading', () => {
  const quote = parseYahoo(YAHOO_PAYLOAD)
  assert.equal(quote.price, '688.01')
  assert.equal(quote.currency, 'EUR')
  assert.equal(quote.quotedAt.getTime(), 1787326512 * 1000)
  // The session window closed at 1787326200, before the quote was stamped: this
  // is a closing price, and the venue is shut.
  assert.equal(quote.marketOpen, false)
  // The price call states what it is pricing, which is what types a holding
  // without anyone classifying it. An ETF and a fund are one mass.
  assert.equal(quote.kind, 'fund')
})

const quoted = (price: number, currency: string) => {
  const meta = { ...YAHOO_PAYLOAD.chart.result[0]!.meta, regularMarketPrice: price, currency }
  const quote = parseYahoo({ chart: { result: [{ meta }] } })
  return [quote.price, quote.currency]
}

test('a price in a fraction of a currency is read in that currency', () => {
  assert.deepEqual(quoted(11058, 'GBp'), ['110.58', 'GBP'])
  assert.deepEqual(quoted(11058, 'GBX'), ['110.58', 'GBP'])
  assert.deepEqual(quoted(12345, 'ILA'), ['123.45', 'ILS'])
  assert.deepEqual(quoted(12345, 'ZAc'), ['123.45', 'ZAR'])
  // A thousandth of a dinar, not a hundredth.
  assert.deepEqual(quoted(12345, 'KWF'), ['12.345', 'KWD'])
  // Divided as a decimal: in floating point, 1.1 / 100 is 0.011000000000000001.
  assert.deepEqual(quoted(1.1, 'GBp'), ['0.011', 'GBP'])
})

test('a code is matched exactly: pounds stay pounds, and an unknown code is only put in upper case', () => {
  assert.deepEqual(quoted(9.6025, 'GBP'), ['9.6025', 'GBP'])
  assert.deepEqual(quoted(100, 'gbp'), ['100', 'GBP'])
  assert.deepEqual(quoted(100, 'usd'), ['100', 'USD'])
})

test('a year of closes is read in the currency its own answer says', () => {
  const history = (currency: string) =>
    parseYahooHistory({
      chart: {
        result: [
          {
            meta: { currency },
            timestamp: [1787001600, 1787088000],
            indicators: { adjclose: [{ adjclose: [11058, 10993] }] },
          },
        ],
      },
    }).map((close) => close.price)
  assert.deepEqual(history('GBp'), ['110.58', '109.93'])
  assert.deepEqual(history('GBP'), ['11058', '10993'])
})

test('a price call that says nothing about what it prices leaves the kind alone', () => {
  const { instrumentType, ...meta } = YAHOO_PAYLOAD.chart.result[0]!.meta
  assert.equal(instrumentType, 'ETF')
  assert.equal(parseYahoo({ chart: { result: [{ meta }] } }).kind, undefined)
})

const namedBy = (names: Record<string, unknown>) =>
  parseYahoo({ chart: { result: [{ meta: { ...YAHOO_PAYLOAD.chart.result[0]!.meta, ...names } }] } }).name

test('a Yahoo answer names what it prices, by its long name rather than its short one', () => {
  assert.equal(
    namedBy({ longName: 'Amundi MSCI World UCITS ETF Acc', shortName: 'AMUNDI MSCI' }),
    'Amundi MSCI World UCITS ETF Acc',
  )
  assert.equal(namedBy({ longName: '  Acme Corporation ' }), 'Acme Corporation')
  assert.equal(namedBy({ shortName: 'AMUNDI MSCI' }), 'AMUNDI MSCI')
  assert.equal(namedBy({ longName: ' ', shortName: 'AMUNDI MSCI' }), 'AMUNDI MSCI')
})

test('an answer that names nothing is a price without a name', () => {
  for (const names of [{}, { longName: '', shortName: '' }, { longName: null, shortName: 12 }])
    assert.equal(namedBy(names), undefined)
  assert.equal(parseCoinGecko({ bitcoin: { eur: 66239 } }, 'bitcoin').name, undefined)
})

test('an unusable answer is an error, never a zero', () => {
  assert.throws(() => parseYahoo({ chart: { result: [] } }))
  assert.throws(() => parseYahoo({}))
  assert.throws(() => parseCoinGecko({ bitcoin: {} }, 'bitcoin'))
})

test('a CoinGecko answer parses in euros, and crypto never closes', () => {
  const quote = parseCoinGecko({ bitcoin: { eur: 66239, last_updated_at: 1787327770 } }, 'bitcoin')
  assert.equal(quote.price, '66239')
  assert.equal(quote.currency, 'EUR')
  assert.equal(quote.marketOpen, true)
})

test('a year of closes parses, and the running day is skipped', () => {
  const yahoo = parseYahooHistory({
    chart: {
      result: [
        {
          timestamp: [1787001600, 1787088000, 1787174400],
          // The day still trading has no adjusted close: writing a zero there
          // would draw a cliff at the right edge of every curve.
          indicators: { adjclose: [{ adjclose: [688.01, 690.5, null] }] },
        },
      ],
    },
  })
  assert.equal(yahoo.length, 2)
  assert.equal(yahoo[0]!.price, '688.01')
  assert.match(yahoo[0]!.quotedOn, /^\d{4}-\d{2}-\d{2}$/)

  const gecko = parseCoinGeckoHistory({
    prices: [
      [1787001600000, 66000],
      [1787088000000, 66500],
      // Two points on one day: the later one wins, one row per day.
      [1787088000000 + 3600_000, 66900],
    ],
  })
  assert.equal(gecko.length, 2)
  assert.equal(gecko[1]!.price, '66900')
})
