import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { addDays, type CalendarDate } from '@abacus/kernel'
import { closeDb, db } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { insertCloses } from './closes.ts'
import { upsertInstrument } from './instruments.ts'
import { closesOf, priceHistory, quotesOf } from './reads.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const MISSING = '00000000-0000-4000-8000-000000000000'
const on = (day: string) => day as CalendarDate

beforeEach(async () => {
  await db()`delete from market.instrument`
})
after(closeDb)

/** An instrument with these closes, `[day, price]`. Gives its id. */
async function quoted(reference: string, closes: [string, string][] = []): Promise<string> {
  const { id } = await upsertInstrument(db(), {
    kind: 'security',
    priceSource: 'yahoo',
    priceSourceRef: reference,
    name: reference,
  })
  await insertCloses(
    db(),
    id,
    closes.map(([quotedOn, price]) => ({ quotedOn: on(quotedOn), price })),
  )
  return id
}

const quote = (instrumentId: string, price: string, quotedAt: string) => db()`
  insert into market.instrument_quote (instrument_id, price, currency, quoted_at)
  values (${instrumentId}, ${price}, 'EUR', ${quotedAt})
`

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

test('the last known price of each instrument is given with its hour, one never priced is absent', async () => {
  const [acme, fund, unpriced, other] = [
    await quoted('ACME'),
    await quoted('WRLD.PA'),
    await quoted('NEW'),
    await quoted('OTHER'),
  ]
  await quote(acme, '154.8', '2026-08-21T15:35:00.123Z')
  await quote(fund, '0.00000001', '2026-01-02T00:00:00Z')
  await quote(other, '1', '2026-01-02T00:00:00Z')

  const quotes = await quotesOf(db(), [acme, fund, unpriced, MISSING, acme])
  assert.deepEqual(
    quotes,
    new Map([
      [acme, { price: '154.80000000', quotedAt: new Date('2026-08-21T15:35:00.123Z') }],
      [fund, { price: '0.00000001', quotedAt: new Date('2026-01-02T00:00:00Z') }],
    ]),
  )
  assert.deepEqual(await quotesOf(db(), []), new Map())
})

test('the closes of each instrument are given oldest first, up to the day asked for', async () => {
  const acme = await quoted('ACME', [
    ['2026-01-05', '11'],
    ['2026-01-02', '10.5'],
    ['2026-01-06', '12.00000001'],
  ])
  const fund = await quoted('WRLD.PA', [['2026-01-05', '520']])
  const other = await quoted('OTHER', [['2026-01-05', '1']])

  const closes = await closesOf(db(), [fund, acme], on('2026-01-05'))
  assert.deepEqual(closes.get(acme), {
    days: ['2026-01-02', '2026-01-05'],
    prices: ['10.50000000', '11.00000000'],
  })
  assert.deepEqual(closes.get(fund), { days: ['2026-01-05'], prices: ['520.00000000'] })
  assert.equal(closes.has(other), false)
  assert.deepEqual((await closesOf(db(), [acme], on('2026-01-06'))).get(acme)?.prices.at(-1), '12.00000001')
})

test('an instrument with no close that old gives its first one, alone, and one with none is absent', async () => {
  const late = await quoted('LATE', [
    ['2026-03-04', '8'],
    ['2026-03-02', '7'],
  ])
  const early = await quoted('EARLY', [
    ['2025-12-31', '3'],
    ['2026-03-02', '4'],
  ])
  const none = await quoted('NONE')

  assert.deepEqual(
    await closesOf(db(), [late, early, none, MISSING, late], on('2026-01-15')),
    new Map([
      [late, { days: ['2026-03-02'], prices: ['7.00000000'] }],
      [early, { days: ['2025-12-31'], prices: ['3.00000000'] }],
    ]),
  )
  assert.deepEqual(await closesOf(db(), [], on('2026-01-15')), new Map())
})

test('the prices of an instrument are read whole, between two days, or for the last days it is known for', async () => {
  const acme = await quoted('ACME', [
    ['2026-01-09', '4'],
    ['2026-01-02', '1'],
    ['2026-01-05', '2'],
    ['2026-01-06', '3'],
  ])
  await quoted('OTHER', [
    ['2026-01-06', '9'],
    ['2026-02-20', '9'],
  ])
  const pricesIn = async (window?: Parameters<typeof priceHistory>[2]) =>
    (await priceHistory(db(), acme, window)).map(({ day, price }) => [day, Number(price)])

  assert.deepEqual(
    [...(await priceHistory(db(), acme, { from: on('2026-01-05'), to: on('2026-01-06') }))],
    [
      { day: '2026-01-05', price: '2.00000000' },
      { day: '2026-01-06', price: '3.00000000' },
    ],
  )
  assert.deepEqual(await pricesIn(), [
    ['2026-01-02', 1],
    ['2026-01-05', 2],
    ['2026-01-06', 3],
    ['2026-01-09', 4],
  ])
  // Days of the calendar, which end on the last price rather than today.
  assert.deepEqual(await pricesIn({ lastDays: 1 }), [['2026-01-09', 4]])
  assert.deepEqual(await pricesIn({ lastDays: 4 }), [
    ['2026-01-06', 3],
    ['2026-01-09', 4],
  ])
  assert.deepEqual(await pricesIn({ from: on('2026-01-07'), to: on('2026-01-08') }), [])
  for (const window of [undefined, { lastDays: 30 }])
    assert.deepEqual([...(await priceHistory(db(), MISSING, window))], [])
})

test('reading the prices of ten times more instruments and days costs the same one query', async () => {
  const held: string[] = []
  for (let i = 0; i < 20; i++) {
    const days = Array.from({ length: 30 }, (_, n): [string, string] => [
      addDays(on('2026-01-01'), n),
      `${n + 1}`,
    ])
    held.push(await quoted(`T${i}`, days))
    await quote(held[i]!, '1', '2026-01-30T00:00:00Z')
  }
  const few = held.slice(0, 2)
  for (const [ids, to] of [
    [few, on('2026-01-03')],
    [held, on('2026-01-30')],
  ] as const) {
    assert.equal(await queriesOf(() => quotesOf(db(), ids)), 1)
    assert.equal(await queriesOf(() => closesOf(db(), ids, to)), 1)
    assert.equal(await queriesOf(() => priceHistory(db(), ids[0]!, { from: on('2026-01-01'), to })), 1)
  }
})
