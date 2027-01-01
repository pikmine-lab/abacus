import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { type Market, startMarket } from '@abacus/test-harness/market'
import { issuerOf, parseGeckoSearch, parseYahooSearch, payoutOf, searchInstruments } from './search.ts'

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

test('a venue quoting in pence is shown in pounds', async () => {
  const [hit] = await searchInstruments('britannia')
  assert.deepEqual([hit?.reference, hit?.price, hit?.currency], ['PNCE.L', '12.00', 'GBP'])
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

const FUND = 'Acme World UCITS ETF'
const VENUES: Record<string, { currency: string; exchDisp: string }> = {
  'WLD.L': { currency: 'USD', exchDisp: 'London' },
  'WLD.DE': { currency: 'EUR', exchDisp: 'XETRA' },
}

/** Runs a search against a source that finds these venues of one fund, for the words typed then for its exact name. */
async function searchAmong(found: { typed: string[]; named: string[] }) {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1)!)
    const listed = url.searchParams.get('q') === FUND ? found.named : found.typed
    const body =
      symbol === 'search'
        ? {
            quotes: listed.map((venue) => ({
              symbol: venue,
              longname: FUND,
              quoteType: 'ETF',
              exchDisp: VENUES[venue]!.exchDisp,
            })),
          }
        : {
            chart: {
              result: [
                {
                  meta: {
                    regularMarketPrice: 100,
                    regularMarketTime: 1_780_000_000,
                    currency: VENUES[symbol]!.currency,
                  },
                },
              ],
            },
          }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = process.env.ABACUS_MARKET_YAHOO_URL
  process.env.ABACUS_MARKET_YAHOO_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    return (await searchInstruments('acme world')).map(({ reference, currency, venue, otherVenues }) => ({
      reference,
      currency,
      venue,
      otherVenues,
    }))
  } finally {
    process.env.ABACUS_MARKET_YAHOO_URL = address
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

test('a fund quoted in several currencies is offered in euros, wherever that line was found', async () => {
  const inEuros = [{ reference: 'WLD.DE', currency: 'EUR', venue: 'XETRA', otherVenues: 1 }]
  // Among the first results, behind the line in dollars.
  assert.deepEqual(await searchAmong({ typed: ['WLD.L', 'WLD.DE'], named: [] }), inEuros)
  // Missing from them, and found by asking for the exact name.
  assert.deepEqual(await searchAmong({ typed: ['WLD.L'], named: ['WLD.L', 'WLD.DE'] }), inEuros)
  // Quoted in dollars only, it stays offered in dollars.
  assert.deepEqual(await searchAmong({ typed: ['WLD.L'], named: ['WLD.L'] }), [
    { reference: 'WLD.L', currency: 'USD', venue: 'London', otherVenues: 0 },
  ])
})
