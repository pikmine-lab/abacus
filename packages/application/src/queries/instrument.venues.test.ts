import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { closeDb, currentDay, defaultTimeZone } from '@abacus/platform'
import { type Context, instrumentVenues, Refusal, type RefusalCode } from '../index.ts'

after(closeDb)

const timeZone = defaultTimeZone()
const person: Context = { userId: 'someone', timeZone, today: currentDay(timeZone) }

const FUND = 'Amundi MSCI World UCITS ETF Acc'

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

test('a fund answers with its venues, each with its price in its currency', async () => {
  assert.deepEqual(await instrumentVenues(person, { fund: FUND }), [
    {
      reference: 'WRLD.PA',
      venue: 'Paris',
      price: { amount: '520', currency: 'EUR' },
      currency: 'EUR',
      available: true,
    },
    {
      reference: 'WRLD.DE',
      venue: 'XETRA',
      price: { amount: '520.5', currency: 'EUR' },
      currency: 'EUR',
      available: true,
    },
  ])
  assert.deepEqual(await instrumentVenues(person, { fund: 'Amundi MSCI World' }), [])
})

test('a venue whose price cannot be read is there, without a price', async (t) => {
  const quotes = [{ symbol: 'RVG.PA', quoteType: 'ETF', longname: 'Rivage Monde' }]
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    url.includes('/v1/finance/search') ? Response.json({ quotes }) : new Response(null, { status: 404 }),
  )
  assert.deepEqual(await instrumentVenues(person, { fund: 'Rivage Monde' }), [
    { reference: 'RVG.PA', venue: null, price: null, currency: null, available: false },
  ])
})

test('a name of fewer than two characters has no venue, and no source is asked', async (t) => {
  const { mock } = t.mock.method(globalThis, 'fetch')
  for (const fund of ['', 'a', '   a   '])
    assert.deepEqual(await instrumentVenues(person, { fund }), [], fund)
  assert.equal(mock.callCount(), 0)
})

test('a name of more than 200 characters is refused, and so is a call without a person', async (t) => {
  assert.deepEqual(await instrumentVenues(person, { fund: 'x'.repeat(200) }), [])

  const { mock } = t.mock.method(globalThis, 'fetch')
  await assert.rejects(instrumentVenues(person, { fund: 'x'.repeat(201) }), refusal('invalid_input'))
  await assert.rejects(instrumentVenues(null, { fund: FUND }), refusal('unauthenticated'))
  assert.equal(mock.callCount(), 0)
})
