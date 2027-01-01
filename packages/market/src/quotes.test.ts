import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { closeDb, db } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { type Instrument, instruments, type NewInstrument, upsertInstrument } from './instruments.ts'
import { refreshQuotes } from './quotes.ts'
import type { Fetcher, HistoricalPrice, HistoryFetcher, Quote } from './sources.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

beforeEach(async () => {
  await db()`delete from market.instrument`
})
after(closeDb)

const ACME: NewInstrument = {
  kind: 'security',
  priceSource: 'yahoo',
  priceSourceRef: 'ACME',
}

/** A source answering one quote and the histories it is given, and what it was asked. */
function source(given: Partial<Quote> = {}, histories: Record<string, HistoricalPrice[]> = {}) {
  const asked = { quotes: [] as string[], histories: [] as string[] }
  const quote: Fetcher = async (_source, reference) => {
    asked.quotes.push(reference)
    return {
      price: '700',
      currency: 'EUR',
      quotedAt: new Date('2026-08-21T15:35:00Z'),
      marketOpen: true,
      ...given,
    }
  }
  const history: HistoryFetcher = async (_source, reference) => {
    asked.histories.push(reference)
    return histories[reference] ?? []
  }
  return { asked, quote, history }
}

/** What a source that answers nothing looks like from here. */
const down: Fetcher & HistoryFetcher = async () => {
  throw new Error('Yahoo answered 429')
}

const quoteOf = async ({ id }: Instrument) => {
  const [row] = await db()`
    select price, currency, quoted_at, market_open from market.instrument_quote where instrument_id = ${id}
  `
  return row
}
const closesOf = async ({ id }: Instrument) => {
  const rows = await db()<HistoricalPrice[]>`
    select quoted_on, price from market.instrument_price where instrument_id = ${id} order by quoted_on
  `
  return rows.map(({ quotedOn, price }) => [quotedOn, Number(price)])
}
const nameOf = async ({ id }: Instrument) => (await instruments(db(), [id]))[0]?.name
const askedAgo = ({ id }: Instrument, minutes: number) => db()`
  update market.instrument_quote set fetched_at = now() - make_interval(mins => ${minutes}) where instrument_id = ${id}
`

test('nothing to refresh asks nothing', async () => {
  const { asked, quote, history } = source()
  await upsertInstrument(db(), ACME)
  await refreshQuotes(db(), [], { quote, history })
  assert.deepEqual(asked, { quotes: [], histories: [] })
})

test('only the instruments given are refreshed, each once', async () => {
  const { asked, quote, history } = source()
  const acme = await upsertInstrument(db(), ACME)
  await upsertInstrument(db(), { ...ACME, priceSourceRef: 'OTHER' })
  await refreshQuotes(db(), [acme.id, acme.id], { quote, history })
  assert.deepEqual(asked, { quotes: ['ACME'], histories: ['ACME'] })
})

test('a quote is stored with its market hour, and as the close of its day', async () => {
  const { quote, history } = source({ marketOpen: false })
  const acme = await upsertInstrument(db(), ACME)
  await refreshQuotes(db(), [acme.id], { quote, history })
  assert.deepEqual(await quoteOf(acme), {
    price: '700.00000000',
    currency: 'EUR',
    quotedAt: new Date('2026-08-21T15:35:00Z'),
    marketOpen: false,
  })
  assert.deepEqual(await closesOf(acme), [['2026-08-21', 700]])
})

test('a price is asked again after fifteen minutes, and a coin after one', async () => {
  const { asked, quote, history } = source()
  const acme = await upsertInstrument(db(), ACME)
  const coin = await upsertInstrument(db(), { ...ACME, priceSource: 'coingecko', priceSourceRef: 'bitcoin' })
  const refresh = () => refreshQuotes(db(), [acme.id, coin.id], { quote, history })
  await refresh()
  asked.quotes.length = 0

  await refresh()
  assert.deepEqual(asked.quotes, [])

  await askedAgo(acme, 14)
  await askedAgo(coin, 2)
  await refresh()
  assert.deepEqual(asked.quotes, ['bitcoin'])

  await askedAgo(acme, 16)
  await refresh()
  assert.deepEqual(asked.quotes, ['bitcoin', 'ACME'])
})

test('the price of a closed venue holds for an hour', async () => {
  const { asked, quote, history } = source({ marketOpen: false })
  const acme = await upsertInstrument(db(), ACME)
  const refresh = () => refreshQuotes(db(), [acme.id], { quote, history })
  await refresh()

  await askedAgo(acme, 59)
  await refresh()
  assert.equal(asked.quotes.length, 1)

  await askedAgo(acme, 61)
  await refresh()
  assert.equal(asked.quotes.length, 2)
})

test('a source that is down leaves the stored price, and stops nothing', async () => {
  const { quote, history } = source()
  const acme = await upsertInstrument(db(), ACME)
  await refreshQuotes(db(), [acme.id], { quote, history })
  const stored = await quoteOf(acme)
  await askedAgo(acme, 60)

  await refreshQuotes(db(), [acme.id], { quote: down, history: down })
  assert.deepEqual(await quoteOf(acme), stored)
})

test('a year of closes is asked for once, and not mistaken for the close of the day', async () => {
  const { asked, quote, history } = source({}, { ACME: [{ quotedOn: '2026-01-02', price: '600' }] })
  const acme = await upsertInstrument(db(), ACME)
  // Only the spot price so far: a single recent close is no history.
  await db()`
    insert into market.instrument_price (instrument_id, quoted_on, price) values (${acme.id}, current_date, 700)
  `
  await refreshQuotes(db(), [acme.id], { quote, history })
  await refreshQuotes(db(), [acme.id], { quote, history })
  assert.deepEqual(asked.histories, ['ACME'])
  assert.deepEqual((await closesOf(acme))[0], ['2026-01-02', 600])
})

test('a history that reaches back less than a month is no history, and is asked for', async () => {
  const { asked, quote, history } = source({}, { ACME: [{ quotedOn: '2026-01-02', price: '600' }] })
  const acme = await upsertInstrument(db(), ACME)
  await db()`
    insert into market.instrument_price (instrument_id, quoted_on, price) values (${acme.id}, current_date - 5, 650)
  `
  await refreshQuotes(db(), [acme.id], { quote, history })
  assert.deepEqual(asked.histories, ['ACME'])
})

test('a history that reaches back more than a month is one, and is not asked for again', async () => {
  const { asked, quote, history } = source({}, { ACME: [{ quotedOn: '2026-01-02', price: '600' }] })
  const acme = await upsertInstrument(db(), ACME)
  await db()`
    insert into market.instrument_price (instrument_id, quoted_on, price) values (${acme.id}, current_date - 60, 650)
  `
  await refreshQuotes(db(), [acme.id], { quote, history })
  assert.deepEqual(asked.histories, [])
})

test('a foreign price converts at the rate of its day, its history close by close', async () => {
  const { asked, quote, history } = source(
    { currency: 'usd', price: '300' },
    {
      ACME: [
        { quotedOn: '2026-08-19', price: '200' },
        { quotedOn: '2026-06-01', price: '100' },
      ],
      'USDEUR=X': [
        { quotedOn: '2026-08-18', price: '0.8' },
        { quotedOn: '2026-08-21', price: '0.85' },
      ],
    },
  )
  const acme = await upsertInstrument(db(), ACME)
  await refreshQuotes(db(), [acme.id], { quote, history })

  assert.deepEqual(await closesOf(acme), [
    ['2026-08-19', 160],
    ['2026-08-21', 255],
  ])
  const stored = await quoteOf(acme)
  assert.deepEqual([stored?.price, stored?.currency], ['255.00000000', 'EUR'])
  // Learnt from the quote: the next history converts without asking for a price.
  assert.equal((await instruments(db(), [acme.id]))[0]?.currency, 'USD')
  assert.deepEqual(asked.histories.sort(), ['ACME', 'USDEUR=X'])
})

test('a history that comes after the price converts in the currency learnt from it', async () => {
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
  const rates = {
    'USDEUR=X': [
      { quotedOn: day(60), price: '0.8' },
      { quotedOn: day(0), price: '0.9' },
    ],
  }
  const acme = await upsertInstrument(db(), ACME)
  const priced = source({ currency: 'USD', price: '300', quotedAt: new Date() }, rates)
  await refreshQuotes(db(), [acme.id], priced)
  assert.deepEqual(await closesOf(acme), [[day(0), 270]])

  // The price is still fresh, so nothing says the currency again.
  const later = source({}, { ...rates, ACME: [{ quotedOn: day(60), price: '100' }] })
  await refreshQuotes(db(), [acme.id], later)
  assert.deepEqual(later.asked.quotes, [])
  assert.deepEqual(await closesOf(acme), [
    [day(60), 80],
    [day(0), 270],
  ])
})

test('a foreign price without a rate is not stored', async () => {
  const { quote, history } = source({ currency: 'USD' }, { ACME: [{ quotedOn: '2026-08-19', price: '200' }] })
  const acme = await upsertInstrument(db(), ACME)
  await refreshQuotes(db(), [acme.id], { quote, history })
  assert.equal(await quoteOf(acme), undefined)
  assert.deepEqual(await closesOf(acme), [])
})

test('no history is filled until a quote has said the unit it comes in', async () => {
  const histories = {
    ACME: [{ quotedOn: '2026-08-19', price: '200' }],
    'USDEUR=X': [{ quotedOn: '2026-08-18', price: '0.8' }],
  }
  const priced = source({ currency: 'USD', quotedAt: new Date('2026-08-19T15:35:00Z') }, histories)
  const acme = await upsertInstrument(db(), ACME)
  await refreshQuotes(db(), [acme.id], { quote: down, history: priced.history })
  assert.deepEqual(await closesOf(acme), [])
  assert.deepEqual(priced.asked.histories, [])

  await refreshQuotes(db(), [acme.id], priced)
  assert.deepEqual(await closesOf(acme), [['2026-08-19', 560]])
})

test('an instrument takes the kind its source gives, and keeps it when the source says nothing', async () => {
  const acme = await upsertInstrument(db(), ACME)
  const typed = source({ kind: 'equity' })
  await refreshQuotes(db(), [acme.id], typed)
  assert.equal((await instruments(db(), [acme.id]))[0]?.kind, 'equity')

  await askedAgo(acme, 60)
  await refreshQuotes(db(), [acme.id], source())
  assert.equal((await instruments(db(), [acme.id]))[0]?.kind, 'equity')
})

test('an instrument takes the name its source gives with the price, in the same call', async () => {
  const acme = await upsertInstrument(db(), ACME)
  const named = source({ name: 'Acme Corporation' })
  await refreshQuotes(db(), [acme.id], named)
  assert.equal(await nameOf(acme), 'Acme Corporation')
  assert.deepEqual(named.asked, { quotes: ['ACME'], histories: ['ACME'] })

  // Declared again, it keeps the name its source gave.
  assert.equal((await upsertInstrument(db(), ACME)).name, 'Acme Corporation')

  // The source is followed when it renames what it prices, once a price is due.
  const renamed = source({ name: 'Acme Holdings' })
  await refreshQuotes(db(), [acme.id], renamed)
  assert.equal(await nameOf(acme), 'Acme Corporation')
  await askedAgo(acme, 60)
  await refreshQuotes(db(), [acme.id], renamed)
  assert.equal(await nameOf(acme), 'Acme Holdings')
  assert.deepEqual(renamed.asked.quotes, ['ACME'])
})

test('a name already stored gives way to the one of the source, or to the reference when it gives none', async () => {
  const acme = await upsertInstrument(db(), ACME)
  const coin = await upsertInstrument(db(), { ...ACME, priceSource: 'coingecko', priceSourceRef: 'bitcoin' })
  const pair = await upsertInstrument(db(), { ...ACME, kind: 'currency', priceSourceRef: 'USDEUR=X' })
  await db()`update market.instrument set name = 'Already there' where id in ${db()([acme.id, coin.id])}`

  await refreshQuotes(db(), [acme.id], source({ name: 'Acme Corporation' }))
  await refreshQuotes(db(), [coin.id, pair.id], source())
  assert.deepEqual(
    [await nameOf(acme), await nameOf(coin), await nameOf(pair)],
    ['Acme Corporation', 'bitcoin', 'USD/EUR'],
  )
})

test('a source that is down leaves the name as it is', async () => {
  const acme = await upsertInstrument(db(), ACME)
  await refreshQuotes(db(), [acme.id], { quote: down, history: down })
  assert.equal(await nameOf(acme), 'ACME')

  await db()`update market.instrument set name = 'Already there' where id = ${acme.id}`
  await refreshQuotes(db(), [acme.id], { quote: down, history: down })
  assert.equal(await nameOf(acme), 'Already there')
})

test('a name is taken even when the price that came with it cannot be stored', async () => {
  const acme = await upsertInstrument(db(), ACME)
  // No rate for these dollars.
  await refreshQuotes(db(), [acme.id], source({ name: 'Acme Corporation', currency: 'USD' }))
  assert.equal(await quoteOf(acme), undefined)
  assert.equal(await nameOf(acme), 'Acme Corporation')
})

test('a negative price is ignored, and a history holding one is not stored at all', async () => {
  const good = source()
  const acme = await upsertInstrument(db(), ACME)
  await refreshQuotes(db(), [acme.id], good)
  const stored = await quoteOf(acme)
  await askedAgo(acme, 60)

  const wrong = source(
    { price: '-1' },
    {
      ACME: [
        { quotedOn: '2026-01-02', price: '600' },
        { quotedOn: '2026-01-05', price: '-600' },
      ],
    },
  )
  await refreshQuotes(db(), [acme.id], wrong)
  assert.deepEqual(await quoteOf(acme), stored)
  assert.deepEqual(await closesOf(acme), [['2026-08-21', 700]])
})

test('with no source given, prices come from the market itself, in one call for the price and one for the year', async (t) => {
  const world = await upsertInstrument(db(), { ...ACME, priceSourceRef: 'WRLD.PA' })
  const { mock } = t.mock.method(globalThis, 'fetch')
  await refreshQuotes(db(), [world.id])
  assert.equal(mock.callCount(), 2)
  assert.equal((await quoteOf(world))?.price, '520.00000000')
  assert.ok((await closesOf(world)).length >= 360)
  assert.equal(await nameOf(world), 'Amundi MSCI World UCITS ETF Acc')
})

test('a new title quoted in pence is priced, and its year too, in pounds then in euros', async () => {
  const pence = await upsertInstrument(db(), { ...ACME, priceSourceRef: 'PNCE.L' })
  await refreshQuotes(db(), [pence.id])
  // 1200 pence are 12 pounds, at 1.15 euros each.
  assert.equal((await quoteOf(pence))?.price, '13.80000000')
  const closes = await closesOf(pence)
  assert.ok(closes.length >= 360)
  assert.deepEqual([...new Set(closes.map(([, price]) => price))], [13.8])
  assert.equal((await instruments(db(), [pence.id]))[0]?.currency, 'GBP')
})

/** How many queries this sends, those the driver asks once for itself left out. */
async function queriesOf(run: () => Promise<void>): Promise<number> {
  const { options } = db()
  const { debug } = options
  let sent = 0
  options.debug = (_connection, query) => {
    if (!query.includes('pg_catalog.pg_type')) sent++
  }
  try {
    await run()
  } finally {
    options.debug = debug
  }
  return sent
}

test('prices that are up to date, with their history, are seen to be so in one query', async () => {
  const closes = [{ quotedOn: '2020-01-01', price: '10' }]
  const references = ['A', 'B', 'C', 'D', 'E', 'F']
  const { asked, quote, history } = source(
    {},
    Object.fromEntries(references.map((reference) => [reference, closes])),
  )
  const ids: string[] = []
  for (const priceSourceRef of references)
    ids.push((await upsertInstrument(db(), { ...ACME, priceSourceRef })).id)
  await refreshQuotes(db(), ids, { quote, history })
  assert.deepEqual([asked.quotes.length, asked.histories.length], [6, 6])

  const again = (some: string[]) => queriesOf(() => refreshQuotes(db(), some, { quote, history }))
  assert.deepEqual([await again(ids.slice(0, 1)), await again(ids)], [1, 1])
  assert.deepEqual([asked.quotes.length, asked.histories.length], [6, 6])
})
