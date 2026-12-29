import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { closeDb, currentDay, defaultTimeZone } from '@abacus/platform'
import { type Context, Refusal, type RefusalCode, searchInstruments } from '../index.ts'

after(closeDb)

const timeZone = defaultTimeZone()
const person: Context = { userId: 'someone', timeZone, today: currentDay(timeZone) }

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('a search answers with each thing found, its price in its currency', async () => {
  assert.deepEqual(await searchInstruments(person, { query: 'msci world' }), [
    {
      source: 'yahoo',
      reference: 'WRLD.PA',
      name: 'Amundi MSCI World UCITS ETF Acc',
      issuer: 'Amundi',
      payout: 'accumulating',
      kind: 'fund',
      typeLabel: 'ETF',
      venue: 'Paris',
      isin: null,
      price: { amount: '520', currency: 'EUR' },
      currency: 'EUR',
      available: true,
      otherVenues: 1,
    },
  ])
  const [share] = await searchInstruments(person, { query: 'acme' })
  assert.deepEqual(share?.price, { amount: '180', currency: 'USD' })
  assert.deepEqual(await searchInstruments(person, { query: 'zzz' }), [])
})

test('what has no price is found without one, a coin keeping the currency it is asked in', async (t) => {
  const quotes = [{ symbol: 'RVG.PA', quoteType: 'EQUITY', longname: 'Rivage' }]
  const coins = [{ id: 'rivage', symbol: 'rvg', name: 'Rivage', market_cap_rank: 9 }]
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    url.includes('/v1/finance/search')
      ? Response.json({ quotes })
      : url.includes('/api/v3/search')
        ? Response.json({ coins })
        : new Response(null, { status: 404 }),
  )
  const found = await searchInstruments(person, { query: 'rivage' })
  assert.deepEqual(
    found.map(({ reference, price, currency, available }) => ({ reference, price, currency, available })),
    [
      { reference: 'RVG.PA', price: null, currency: null, available: false },
      { reference: 'rivage', price: null, currency: 'EUR', available: true },
    ],
  )
})

test('a search of fewer than two characters finds nothing, and no source is asked', async (t) => {
  const { mock } = t.mock.method(globalThis, 'fetch')
  for (const query of ['', 'a', '   a   '])
    assert.deepEqual(await searchInstruments(person, { query }), [], query)
  assert.equal(mock.callCount(), 0)
})

test('a search of more than 200 characters is refused, and so is one without a person', async (t) => {
  assert.deepEqual(await searchInstruments(person, { query: 'x'.repeat(200) }), [])

  const { mock } = t.mock.method(globalThis, 'fetch')
  await assert.rejects(searchInstruments(person, { query: 'x'.repeat(201) }), refusal('invalid_input'))
  await assert.rejects(searchInstruments(null, { query: 'acme' }), refusal('unauthenticated'))
  assert.equal(mock.callCount(), 0)
})
