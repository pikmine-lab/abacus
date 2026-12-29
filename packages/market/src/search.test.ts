import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { type Market, startMarket } from '@abacus/test-harness/market'
import { issuerOf, parseGeckoSearch, parseYahooSearch, payoutOf } from './search.ts'

let market: Market
before(async () => {
  market = await startMarket()
})
after(() => market.close())

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${market.url}${path}`)
  return { status: response.status, body: await response.json() }
}

test('a Yahoo search finds the known share, and nothing for an unknown term', async () => {
  const hits = parseYahooSearch((await get('/v1/finance/search?q=acme&quotesCount=25&newsCount=0')).body)
  assert.deepEqual(
    hits.map((hit) => hit.symbol),
    ['ACME'],
  )
  assert.deepEqual(parseYahooSearch((await get('/v1/finance/search?q=zzz')).body), [])
})

test('a CoinGecko search finds the known coin, and nothing for an unknown term', async () => {
  const hits = parseGeckoSearch((await get('/api/v3/search?query=bitcoin')).body)
  assert.deepEqual(
    hits.map((hit) => hit.reference),
    ['bitcoin'],
  )
  assert.deepEqual(parseGeckoSearch((await get('/api/v3/search?query=zzz')).body), [])
})

test('search keeps only what can be held', () => {
  const listings = parseYahooSearch({
    quotes: [
      {
        symbol: 'CW8.PA',
        longname: 'Amundi MSCI World',
        quoteType: 'ETF',
        exchDisp: 'Paris',
        typeDisp: 'ETF',
      },
      { symbol: '^N100', shortname: 'Euronext 100', quoteType: 'INDEX' },
      { symbol: 'AAPL', shortname: 'Apple', quoteType: 'EQUITY', exchDisp: 'NASDAQ' },
    ],
  })
  // An index is not something one holds, so it never turns up as a candidate.
  assert.deepEqual(
    listings.map((l) => l.symbol),
    ['CW8.PA', 'AAPL'],
  )
})

test('coins come back ordered by market cap', () => {
  const coins = parseGeckoSearch({
    coins: [
      { id: 'bitcoin-cash-sv', symbol: 'bsv', name: 'Bitcoin SV', market_cap_rank: 120 },
      { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', market_cap_rank: 1 },
      { id: 'dog-bitcoin', symbol: 'dog', name: 'Dog (Bitcoin)', market_cap_rank: null },
    ],
  })
  assert.deepEqual(
    coins.map((h) => h.reference),
    ['bitcoin', 'bitcoin-cash-sv', 'dog-bitcoin'],
  )
})

test('what tells two trackers of the same index apart is read off their names', () => {
  assert.equal(issuerOf('iShares Core S&P 500 UCITS ETF USD (Acc)'), 'iShares')
  assert.equal(issuerOf('Amundi Index Solutions - Amundi MSCI World'), 'Amundi')
  assert.equal(payoutOf('iShares Core S&P 500 UCITS ETF USD (Acc)'), 'accumulating')
  assert.equal(payoutOf('Vanguard S&P 500 UCITS ETF USD Accumulation'), 'accumulating')
  assert.equal(payoutOf('iShares Core S&P 500 UCITS ETF USD Dist'), 'distributing')
  // "Inc" is Incorporated far more often than Income: reading it as a payout
  // policy turned Apple Inc. into a distributing fund.
  assert.equal(payoutOf('Apple Inc.'), null)
  assert.equal(payoutOf('Apple Hospitality REIT, Inc.'), null)
})
